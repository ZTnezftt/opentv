import { randomUUID } from 'node:crypto';
import { changedSources, sourceVersions } from './review.ts';
import type { GlobalAssetNodeSnapshot } from '../../shared/global-assets.ts';
import { GlobalAssetStore, normalizeLookKey } from './store.ts';
import type { GlobalAsset, GlobalLook, LookScope } from './types.ts';

/**
 * Shared decision contract used by both:
 * 1) Server-side cheap LLM matching (Phase 2 eval)
 * 2) External Agent takeover (MCP / CLI) — zero server-side LLM calls required.
 */
export interface LookMatchDecision {
  matchedLookIds: string[];
  /**
   * Optional list of acceptable candidate look IDs when multiple looks fit the shot
   * (e.g. two pajama sets). Downstream deterministically selects exactly one via pickBestLookCandidate.
   */
  candidateLookIds?: string[];
  sceneId?: string | null;
  needCreate: boolean;
  proposedNewLooks?: Array<{
    role: string;
    key: string;
    components: {
      base: string;
      outfit?: string;
      makeup?: string;
    };
    scope?: LookScope;
    reason?: string;
  }>;
  reason?: string;
}

export interface LookSelectionContext {
  /** Look IDs used in the previous shot / current scene to preserve continuity. */
  previousLookIds?: string[];
}

export interface ResolvedAgentDecision {
  ok: boolean;
  /** Resolved existing looks (zero-LLM, exact ID lookup). */
  matchedLooks: GlobalLook[];
  /** Deterministically chosen single look when candidateLookIds is provided (or single matchedLook). */
  selectedLook?: GlobalLook;
  /** Remaining valid alternates for optional manual switching in UI. */
  alternateLooks: GlobalLook[];
  /** Resolved scene asset, if provided. */
  scene?: GlobalAsset;
  /** Proposed new looks whose component IDs exist and are not already in the store. */
  validatedNewLooks: Array<{
    role: string;
    normalizedKey: string;
    base: GlobalAsset;
    outfit?: GlobalAsset;
    makeup?: string;
    scope: LookScope;
    reason?: string;
  }>;
  /** Proposals that already hit an existing look by exact normalized key+scope (deduped without LLM). */
  dedupedExistingLooks: GlobalLook[];
  /** Validation errors (e.g., hallucinated IDs, missing base character). */
  errors: string[];
}

/**
 * Deterministically picks exactly ONE look from multiple acceptable candidates:
 * 1) Continuity (used in previous shot / current scene)
 * 2) Readiness (confirmed + hasImage + fresh > hasImage + fresh > draft/stale > noImage)
 * 3) Default flag (isDefault === true)
 * 4) Latest updatedAt timestamp
 */
export function pickBestLookCandidate(
  candidates: GlobalLook[],
  staleLookIds: ReadonlySet<string>,
  context?: LookSelectionContext,
): { selected?: GlobalLook; alternates: GlobalLook[] } {
  if (candidates.length === 0) return { alternates: [] };
  if (candidates.length === 1) return { selected: candidates[0], alternates: [] };

  const prevSet = new Set(context?.previousLookIds ?? []);
  const readinessScore = (look: GlobalLook): number => {
    const hasImg = Boolean(look.refImage);
    const fresh = !staleLookIds.has(look.id);
    if (look.status === 'confirmed' && hasImg && fresh) return 3;
    if (hasImg && fresh) return 2;
    if (hasImg) return 1;
    return 0;
  };

  const ranked = [...candidates].sort((a, b) => {
    const contA = prevSet.has(a.id) ? 1 : 0;
    const contB = prevSet.has(b.id) ? 1 : 0;
    if (contA !== contB) return contB - contA;

    const readyDiff = readinessScore(b) - readinessScore(a);
    if (readyDiff !== 0) return readyDiff;

    const defA = a.isDefault ? 1 : 0;
    const defB = b.isDefault ? 1 : 0;
    if (defA !== defB) return defB - defA;

    return b.updatedAt.localeCompare(a.updatedAt);
  });

  return { selected: ranked[0], alternates: ranked.slice(1) };
}

/**
 * Deterministically validates and resolves a LookMatchDecision submitted by an external Agent.
 * Never calls any LLM or generation provider.
 */
export async function resolveAgentDecision(
  store: GlobalAssetStore,
  decision: LookMatchDecision,
  context?: LookSelectionContext,
): Promise<ResolvedAgentDecision> {
  const errors: string[] = [];
  const matchedLooks: GlobalLook[] = [];
  const candidateLooks: GlobalLook[] = [];
  const validatedNewLooks: ResolvedAgentDecision['validatedNewLooks'] = [];
  const dedupedExistingLooks: GlobalLook[] = [];

  for (const lookId of decision.matchedLookIds ?? []) {
    const look = await store.getLookById(lookId);
    if (!look) {
      errors.push(`Unknown look id: ${lookId}`);
      continue;
    }
    matchedLooks.push(look);
  }

  for (const lookId of decision.candidateLookIds ?? []) {
    const look = await store.getLookById(lookId);
    if (!look) {
      errors.push(`Unknown candidate look id: ${lookId}`);
      continue;
    }
    if (!candidateLooks.some(item => item.id === look.id)) {
      candidateLooks.push(look);
    }
  }

  let scene: GlobalAsset | undefined;
  if (decision.sceneId) {
    const found = await store.getAssetById(decision.sceneId);
    if (!found || found.tier !== 'scene') {
      errors.push(`Unknown or non-scene id: ${decision.sceneId}`);
    } else {
      scene = found;
    }
  }

  for (const proposal of decision.proposedNewLooks ?? []) {
    const scope: LookScope = proposal.scope ?? 'global';
    const normalizedKey = normalizeLookKey(proposal.key);
    if (!normalizedKey) {
      errors.push(`Invalid empty look key for role "${proposal.role}"`);
      continue;
    }

    const base = await store.getAssetById(proposal.components.base);
    if (!base) {
      errors.push(`Invalid base asset id "${proposal.components.base}" for key "${normalizedKey}"`);
      continue;
    }

    let outfit: GlobalAsset | undefined;
    if (proposal.components.outfit) {
      const foundOutfit = await store.getAssetById(proposal.components.outfit);
      if (!foundOutfit || foundOutfit.tier !== 'prop') {
        errors.push(`Invalid outfit asset id "${proposal.components.outfit}" for key "${normalizedKey}"`);
        continue;
      }
      outfit = foundOutfit;
    }

    // Exact key dedup check: if Agent proposed a look/state that already exists, reuse it directly.
    const existing = await store.getLookByKey(normalizedKey);
    if (existing && existing.baseId === base.id && existing.components.outfit === proposal.components.outfit &&
        existing.components.makeup === proposal.components.makeup) {
      dedupedExistingLooks.push(existing);
      continue;
    }

    validatedNewLooks.push({
      role: proposal.role.trim() || base.name,
      normalizedKey,
      base,
      outfit,
      makeup: proposal.components.makeup?.trim() || undefined,
      scope,
      reason: proposal.reason,
    });
  }

  const derived = await store.getDerivedIndex();
  const staleSet = new Set(derived.staleLookIds);
  const pool = candidateLooks.length > 0 ? candidateLooks : matchedLooks;
  const { selected: selectedLook, alternates: alternateLooks } = pickBestLookCandidate(
    pool,
    staleSet,
    context,
  );

  return {
    ok: errors.length === 0,
    matchedLooks,
    selectedLook,
    alternateLooks,
    scene,
    validatedNewLooks,
    dedupedExistingLooks,
    errors,
  };
}

import { lookPrompt, type KeyframeSlotInput } from './assembly.ts';
export { buildKeyframeAssemblyPlan, DEFAULT_MAX_REF_IMAGES, type KeyframeAssemblyPlan, type KeyframeSlotInput } from './assembly.ts';

export interface EnsureLookRequest {
  id?: string;
  /** Normalized key, e.g. "苏晚|婚纱|沾酒污" */
  key: string;
  baseId: string;
  role: string;
  name: string;
  description: string;
  components: {
    base: string;
    outfit?: string;
    makeup?: string;
  };
  scope: LookScope;
  /** Optional relative file target under global-assets/files/ */
  fileTarget?: string;
}

export interface EnsureLookResult {
  look: GlobalLook;
  outcome: 'cache_hit' | 'generated' | 'deduped_inflight';
  promptUsed?: string;
}

// Only explicit asset creation requests share an in-flight render. Shot assembly is read-only.
const inFlightLookPromises = new Map<string, Promise<GlobalLook>>();

export async function ensureLookImageWithDedup(
  store: GlobalAssetStore,
  request: EnsureLookRequest,
  generateFn: (params: {
    prompt: string;
    baseRefImages: string[];
    outfitRefImages: string[];
    request: EnsureLookRequest;
  }) => Promise<Buffer>,
): Promise<EnsureLookResult> {
  const inflightKey = `${store.rootDir}::${request.id ?? JSON.stringify(request)}`;
  const active = inFlightLookPromises.get(inflightKey);
  if (active) {
    const look = await active;
    return { look, outcome: 'deduped_inflight' };
  }

  let outcome: EnsureLookResult['outcome'] = 'generated';
  let promptUsed: string | undefined;

  // Claim the inflight slot synchronously before any await so concurrent callers share this exact promise.
  const task = (async () => {
    const index = await store.readIndex();
    const existing = index.looks.find(l => request.id ? l.id === request.id :
      request.fileTarget && l.refImage === request.fileTarget && l.baseId === request.baseId &&
      l.description === request.description && l.key === normalizeLookKey(request.key));
    if (existing && existing.baseId !== request.baseId) throw new Error('Look owner mismatch');
    if (existing?.refImage) {
      outcome = 'cache_hit';
      return existing;
    }

    const base = index.assets.find(a => a.id === request.baseId);
    if (!base) {
      throw new Error(`Cannot ensure look "${request.key}": base asset "${request.baseId}" not found.`);
    }
    const outfit = request.components.outfit ? index.assets.find(a => a.id === request.components.outfit) : undefined;

    if (request.components.outfit && !outfit) throw new Error('Missing outfit: ' + request.components.outfit);
    promptUsed = lookPrompt(base, outfit, request);

    const imageBytes = await generateFn({
      prompt: promptUsed,
      baseRefImages: base.refImages.map(img => img.path),
      outfitRefImages: outfit ? outfit.refImages.map(img => img.path) : [],
      request,
    });
    const savedPath = await store.saveFile(request.fileTarget ?? `looks/${randomUUID()}.png`, imageBytes);
    return store.upsertLook({
      id: existing?.id ?? request.id,
      sourceParentVersions: { base: base.version, ...(outfit ? { outfit: outfit.version } : {}) },
      baseId: request.baseId,
      role: request.role,
      name: request.name,
      description: request.description,
      components: request.components,
      key: request.key,
      refImage: savedPath,
      scope: request.scope,
      status: existing?.status ?? 'draft',
    });
  })();

  inFlightLookPromises.set(inflightKey, task);
  try {
    const look = await task;
    return { look, outcome, ...(promptUsed ? { promptUsed } : {}) };
  } finally {
    inFlightLookPromises.delete(inflightKey);
  }
}

export type KeyframeSourceSnapshot = GlobalAssetNodeSnapshot;

export async function captureKeyframeSourceSnapshot(
  store: GlobalAssetStore,
  slots: KeyframeSlotInput[],
  keyframeTakeId: string,
): Promise<KeyframeSourceSnapshot> {
  return sourceVersions(await store.readIndex(), slots, keyframeTakeId);
}

/**
 * Checks whether an already-generated L2 keyframe should be reviewed due to upstream changes.
 * Non-cascading: acknowledging a stale L1 look without regenerating it does NOT bump look.version,
 * so the downstream L2 keyframe stays fresh unless L1 was actually regenerated.
 */
export async function checkKeyframeAndVideoStale(
  store: GlobalAssetStore,
  snapshot: KeyframeSourceSnapshot,
  videoSourceKeyframeTakeId?: string,
): Promise<{
  keyframeStale: boolean;
  changedLookIds: string[];
  changedAssetIds: string[];
  videoStale: boolean;
}> {
  return {
    ...changedSources(await store.readIndex(), snapshot),
    videoStale: Boolean(videoSourceKeyframeTakeId) && videoSourceKeyframeTakeId !== snapshot.keyframeTakeId,
  };
}
