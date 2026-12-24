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
    const existing = await store.getLookByKey(normalizedKey, scope);
    if (existing) {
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

export interface KeyframeSlotInput {
  /** Priority order: lead > scene > supporting > prop > extra */
  slot: 'lead' | 'scene' | 'supporting' | 'prop' | 'extra';
  /** Derived look/state id (Layer 1) */
  lookId?: string;
  /** Or direct base asset id (Layer 0, e.g. prop or [待补图] extra) */
  assetId?: string;
  /** Optional inline text fallback when neither look nor asset exists */
  inlineText?: string;
}

export interface KeyframeAssemblyPlan {
  promptSegments: string[];
  refImages: Array<{ slot: KeyframeSlotInput['slot']; id: string; path: string; label: string }>;
  textOnlyItems: Array<{ slot: KeyframeSlotInput['slot']; id?: string; reason: 'no_image' | 'truncated_by_limit' | 'inline'; text: string }>;
  staleLookIds: string[];
  missingIds: string[];
}

const SLOT_PRIORITY: Record<KeyframeSlotInput['slot'], number> = {
  lead: 0,
  scene: 1,
  supporting: 2,
  prop: 3,
  extra: 4,
};

export const DEFAULT_MAX_REF_IMAGES = 12;

/**
 * Pure simulation of Layer-2 keyframe assembly from Layer-0 anchors and Layer-1 derived states.
 * Respects `maxRefImages` (default 12) by keeping highest-priority images and demoting overflow items to text prompts.
 * Reads live `anchorPrompt` directly from parent assets so a single edit syncs everywhere.
 */
export async function buildKeyframeAssemblyPlan(
  store: GlobalAssetStore,
  shotPrompt: string,
  slots: KeyframeSlotInput[],
  options?: { maxRefImages?: number; stylePrompt?: string },
): Promise<KeyframeAssemblyPlan> {
  const maxRefImages = options?.maxRefImages ?? DEFAULT_MAX_REF_IMAGES;
  const derived = await store.getDerivedIndex();
  const staleSet = new Set(derived.staleLookIds);
  const sorted = [...slots].sort((a, b) => SLOT_PRIORITY[a.slot] - SLOT_PRIORITY[b.slot]);

  const refImages: KeyframeAssemblyPlan['refImages'] = [];
  const textOnlyItems: KeyframeAssemblyPlan['textOnlyItems'] = [];
  const promptSegments: string[] = [];
  const staleLookIds: string[] = [];
  const missingIds: string[] = [];

  if (options?.stylePrompt?.trim()) {
    promptSegments.push(options.stylePrompt.trim());
  }

  for (const item of sorted) {
    if (item.lookId) {
      const look = await store.getLookById(item.lookId);
      if (!look) {
        missingIds.push(item.lookId);
        continue;
      }
      if (staleSet.has(look.id)) staleLookIds.push(look.id);
      const base = await store.getAssetById(look.baseId);
      const outfit = look.components.outfit ? await store.getAssetById(look.components.outfit) : undefined;
      const text = [
        base?.anchorPrompt || base?.description,
        outfit?.anchorPrompt || outfit?.description,
        look.components.makeup,
        !base?.anchorPrompt && !outfit?.anchorPrompt ? look.description : undefined,
      ].filter(Boolean).join(', ');
      if (text) promptSegments.push(`${look.name}: ${text}`);

      if (look.refImage) {
        if (refImages.length < maxRefImages) {
          refImages.push({ slot: item.slot, id: look.id, path: look.refImage, label: look.name });
        } else {
          textOnlyItems.push({ slot: item.slot, id: look.id, reason: 'truncated_by_limit', text });
        }
      } else {
        textOnlyItems.push({ slot: item.slot, id: look.id, reason: 'no_image', text });
      }
      continue;
    }

    if (item.assetId) {
      const asset = await store.getAssetById(item.assetId);
      if (!asset) {
        missingIds.push(item.assetId);
        continue;
      }
      const text = asset.anchorPrompt || asset.description;
      if (text) promptSegments.push(`${asset.name}: ${text}`);

      const firstImg = asset.refImages[0];
      if (firstImg) {
        if (refImages.length < maxRefImages) {
          refImages.push({ slot: item.slot, id: asset.id, path: firstImg.path, label: asset.name });
        } else {
          textOnlyItems.push({ slot: item.slot, id: asset.id, reason: 'truncated_by_limit', text });
        }
      } else {
        textOnlyItems.push({ slot: item.slot, id: asset.id, reason: 'no_image', text });
      }
      continue;
    }

    if (item.inlineText?.trim()) {
      const t = item.inlineText.trim();
      promptSegments.push(t);
      textOnlyItems.push({ slot: item.slot, reason: 'inline', text: t });
    }
  }

  if (shotPrompt.trim()) {
    promptSegments.push(shotPrompt.trim());
  }

  return {
    promptSegments,
    refImages,
    textOnlyItems,
    staleLookIds,
    missingIds,
  };
}

export interface EnsureLookRequest {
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
  fileTarget: string;
}

export interface EnsureLookResult {
  look: GlobalLook;
  outcome: 'cache_hit' | 'generated' | 'deduped_inflight';
  promptUsed?: string;
}

/**
 * Per-store in-flight deduplication registry so concurrent shots needing the same missing L1 look
 * wait for a single image-generation call instead of spending twice.
 */
const inFlightLookPromises = new Map<string, Promise<GlobalLook>>();

/**
 * Step 1 of the two-stage derivation pipeline:
 * 1) Cache hit (existing L1 look with refImage) -> reuse immediately with zero generation cost.
 * 2) Cache miss (absent or [待补图]) -> generate from L0 base image + live anchorPrompt + delta prompt,
 *    save into L1 (default status: draft, recording parentVersions), and reuse for all subsequent shots.
 */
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
  const inflightKey = `${store.rootDir}::${request.scope}::${normalizeLookKey(request.key)}`;
  const active = inFlightLookPromises.get(inflightKey);
  if (active) {
    const look = await active;
    return { look, outcome: 'deduped_inflight' };
  }

  let outcome: EnsureLookResult['outcome'] = 'generated';
  let promptUsed: string | undefined;

  // Claim the inflight slot synchronously before any await so concurrent callers share this exact promise.
  const task = (async () => {
    const existing = await store.getLookByKey(request.key, request.scope);
    if (existing?.refImage) {
      outcome = 'cache_hit';
      return existing;
    }

    const base = await store.getAssetById(request.baseId);
    if (!base) {
      throw new Error(`Cannot ensure look "${request.key}": base asset "${request.baseId}" not found.`);
    }
    const outfit = request.components.outfit ? await store.getAssetById(request.components.outfit) : undefined;

    promptUsed = [
      base.anchorPrompt || base.description,
      outfit?.anchorPrompt || outfit?.description,
      request.components.makeup || request.description,
    ]
      .filter(Boolean)
      .join(', ');

    const imageBytes = await generateFn({
      prompt: promptUsed,
      baseRefImages: base.refImages.map(img => img.path),
      outfitRefImages: outfit ? outfit.refImages.map(img => img.path) : [],
      request,
    });
    const savedPath = await store.saveFile(request.fileTarget, imageBytes);
    return store.upsertLook({
      id: existing?.id,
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

export interface KeyframeSourceSnapshot {
  /** Version snapshot of assets/looks actually used when this L2 keyframe was generated */
  assetVersions: Record<string, number>;
  lookVersions: Record<string, number>;
  /** Opaque take ID or content hash of the rendered L2 keyframe image */
  keyframeTakeId: string;
}

/**
 * Records a lightweight version-only snapshot (no duplicated prompts) when an L2 keyframe finishes rendering.
 */
export async function captureKeyframeSourceSnapshot(
  store: GlobalAssetStore,
  slots: KeyframeSlotInput[],
  keyframeTakeId: string,
): Promise<KeyframeSourceSnapshot> {
  const assetVersions: Record<string, number> = {};
  const lookVersions: Record<string, number> = {};

  for (const slot of slots) {
    if (slot.lookId) {
      const look = await store.getLookById(slot.lookId);
      if (look) {
        lookVersions[look.id] = look.version;
        const base = await store.getAssetById(look.baseId);
        if (base) assetVersions[base.id] = base.version;
        if (look.components.outfit) {
          const outfit = await store.getAssetById(look.components.outfit);
          if (outfit) assetVersions[outfit.id] = outfit.version;
        }
      }
    } else if (slot.assetId) {
      const asset = await store.getAssetById(slot.assetId);
      if (asset) assetVersions[asset.id] = asset.version;
    }
  }

  return { assetVersions, lookVersions, keyframeTakeId };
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
  const changedLookIds: string[] = [];
  const changedAssetIds: string[] = [];

  for (const [lookId, recordedVersion] of Object.entries(snapshot.lookVersions)) {
    const current = await store.getLookById(lookId);
    if (!current || current.version > recordedVersion) {
      changedLookIds.push(lookId);
    }
  }

  for (const [assetId, recordedVersion] of Object.entries(snapshot.assetVersions)) {
    const current = await store.getAssetById(assetId);
    if (!current || current.version > recordedVersion) {
      changedAssetIds.push(assetId);
    }
  }

  const videoStale =
    Boolean(videoSourceKeyframeTakeId) &&
    videoSourceKeyframeTakeId !== snapshot.keyframeTakeId;

  return {
    keyframeStale: changedLookIds.length > 0 || changedAssetIds.length > 0,
    changedLookIds,
    changedAssetIds,
    videoStale,
  };
}

