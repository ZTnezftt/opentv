import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { GlobalAssetNodeSnapshot, GlobalAssetSlotRef } from '../../shared/global-assets.ts';
import type { AssetItem, AssetRef, CanvasDocument } from '../../shared/types.ts';
import { toAssetRef } from '../projects/asset-paths.ts';
import type { ProjectStore } from '../projects/store.ts';
import {
  buildKeyframeAssemblyPlan,
  captureKeyframeSourceSnapshot,
  DEFAULT_MAX_REF_IMAGES,
  ensureLookImageWithDedup,
  type EnsureLookRequest,
  type EnsureLookResult,
  type KeyframeAssemblyPlan,
} from './agent.ts';
import { GlobalAssetStore } from './store.ts';

export interface EnsuredLookSummary {
  lookId: string;
  key: string;
  outcome: EnsureLookResult['outcome'];
}

export interface MaterializedGlobalAssets {
  plan: KeyframeAssemblyPlan;
  assembledPrompt: string;
  materializedRefs: AssetRef[];
  materializedPaths: string[];
  ensuredLooks: EnsuredLookSummary[];
  resolvedSlots: GlobalAssetSlotRef[];
  gaStore: GlobalAssetStore;
}

export type GenerateLookImageFn = (params: {
  prompt: string;
  referenceImagePaths: string[];
  request: EnsureLookRequest;
}) => Promise<Buffer>;

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

function mimeFromFilePath(filePath: string): string {
  return MIME_BY_EXT[path.extname(filePath).toLowerCase()] ?? 'image/png';
}

function safeLookFileTarget(idOrKey: string): string {
  const slug = idOrKey
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'look';
  return `looks/${slug}.png`;
}

/**
 * Opt-in bridge for Phase 3A + 3B:
 * - Returns null (zero side effects) when a project has no global-assets library or a node has no slots.
 * - Step 1 (Phase 3B): when `generateLookImage` is provided, ensures missing or [待补图] L1 looks
 *   via `ensureLookImageWithDedup` (concurrent shots share a single generation call) before assembly.
 * - Step 2 (Phase 3A): assembles the live prompt + reference image list (default maxRefImages = 12)
 *   and copies each hit image into <projectRoot>/assets/images/ via ProjectStore.
 */
export async function resolveAndMaterializeNodeGlobalAssets(params: {
  projectRoot: string;
  projectId: string;
  canvasId: string;
  nodeId: string;
  basePrompt: string;
  slots?: GlobalAssetSlotRef[];
  projectStore: ProjectStore;
  maxRefImages?: number;
  stylePrompt?: string;
  generateLookImage?: GenerateLookImageFn;
}): Promise<MaterializedGlobalAssets | null> {
  const { projectRoot, projectId, canvasId, nodeId, basePrompt, slots, projectStore, generateLookImage } = params;
  if (!slots || slots.length === 0) return null;

  const gaStore = new GlobalAssetStore(projectRoot);
  if (!existsSync(gaStore.indexPath)) return null;

  const ensuredLooks: EnsuredLookSummary[] = [];
  const resolvedSlots: GlobalAssetSlotRef[] = [];

  // Step 1: Ensure any missing or [待补图] reusable L1 looks before assembling L2 keyframe.
  for (const slot of slots) {
    if (!generateLookImage) {
      resolvedSlots.push(slot);
      continue;
    }

    let request: EnsureLookRequest | undefined;
    if (slot.lookId) {
      const existing = await gaStore.getLookById(slot.lookId);
      if (existing && !existing.refImage) {
        request = {
          key: existing.key,
          baseId: existing.baseId,
          role: existing.role,
          name: existing.name,
          description: existing.description,
          components: existing.components,
          scope: existing.scope,
          fileTarget: safeLookFileTarget(existing.id),
        };
      }
    } else if (slot.ensure) {
      request = {
        key: slot.ensure.key,
        baseId: slot.ensure.baseId,
        role: slot.ensure.role,
        name: slot.ensure.name,
        description: slot.ensure.description,
        components: {
          base: slot.ensure.baseId,
          ...(slot.ensure.outfit ? { outfit: slot.ensure.outfit } : {}),
          ...(slot.ensure.makeup ? { makeup: slot.ensure.makeup } : {}),
        },
        scope: slot.ensure.scope ?? 'episode',
        fileTarget: safeLookFileTarget(`${slot.ensure.baseId}-${slot.ensure.name}`),
      };
    }

    if (!request) {
      resolvedSlots.push(slot);
      continue;
    }

    const ensured = await ensureLookImageWithDedup(
      gaStore,
      request,
      async ({ prompt, baseRefImages, outfitRefImages, request: req }) => {
        const referenceImagePaths: string[] = [];
        for (const rel of [...baseRefImages, ...outfitRefImages]) {
          try {
            const abs = gaStore.resolveFilePath(rel);
            if (existsSync(abs)) referenceImagePaths.push(abs);
          } catch {
            console.warn('Skipping an invalid global look reference path.');
          }
        }
        return generateLookImage({ prompt, referenceImagePaths, request: req });
      },
    );

    ensuredLooks.push({
      lookId: ensured.look.id,
      key: ensured.look.key,
      outcome: ensured.outcome,
    });
    resolvedSlots.push({
      ...slot,
      lookId: ensured.look.id,
    });
  }

  // Step 2: Assemble L2 keyframe plan from live L0 anchorPrompts + ready L1 look images.
  const plan = await buildKeyframeAssemblyPlan(gaStore, basePrompt, resolvedSlots, {
    maxRefImages: params.maxRefImages ?? DEFAULT_MAX_REF_IMAGES,
    stylePrompt: params.stylePrompt,
  });

  const materializedRefs: AssetRef[] = [];
  const materializedPaths: string[] = [];

  for (const item of plan.refImages) {
    let absSource: string;
    try {
      absSource = gaStore.resolveFilePath(item.path);
    } catch {
      continue;
    }
    if (!existsSync(absSource)) continue;

    const buffer = await readFile(absSource);
    const filename = path.basename(absSource);
    const saved: AssetItem = await projectStore.saveAssetBuffer(projectId, {
      buffer,
      filename,
      kind: 'image',
      category: 'image',
      role: 'reference',
      mimeType: mimeFromFilePath(absSource),
      canvasId,
      nodeId,
      source: 'local',
      prompt: `global-assets:${item.id}`,
    });
    materializedRefs.push(toAssetRef(saved));
    materializedPaths.push(await projectStore.resolveAssetAbsolutePath(projectId, saved.relativePath));
  }

  return {
    plan,
    assembledPrompt: plan.promptSegments.join('\n'),
    materializedRefs,
    materializedPaths,
    ensuredLooks,
    resolvedSlots,
    gaStore,
  };
}

/**
 * Records a lightweight version-only snapshot (never duplicating prompts) after an L2 image node renders.
 */
export async function recordNodeGlobalAssetSnapshot(
  gaStore: GlobalAssetStore,
  slots: GlobalAssetSlotRef[],
  keyframeTakeId: string,
): Promise<GlobalAssetNodeSnapshot> {
  return captureKeyframeSourceSnapshot(gaStore, slots, keyframeTakeId);
}

/**
 * Finds the upstream L2 keyframe take ID feeding a video node (used for non-cascading L3 stale tracking).
 */
export function findUpstreamKeyframeTakeId(canvas: CanvasDocument, videoNodeId: string): string | undefined {
  const nodesById = new Map(canvas.nodes.map(n => [n.id, n]));
  const incoming = canvas.edges.filter(e => e.target === videoNodeId);
  const preferred =
    incoming.find(e => e.targetHandle === 'first_frame') ??
    incoming.find(e => {
      const src = nodesById.get(e.source);
      return src?.type === 'image' && e.targetHandle !== 'end_frame' && e.targetHandle !== 'last_frame';
    });
  if (!preferred) return undefined;
  const srcNode = nodesById.get(preferred.source);
  if (!srcNode || srcNode.type !== 'image') return undefined;
  return srcNode.data.globalAssetSnapshot?.keyframeTakeId ?? srcNode.data.outputAssets?.[0]?.id;
}
