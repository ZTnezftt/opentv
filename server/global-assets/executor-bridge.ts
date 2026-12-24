import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { GlobalAssetNodeSnapshot, GlobalAssetSlotRef } from '../../shared/global-assets.ts';
import type { AssetItem, AssetRef } from '../../shared/types.ts';
import { toAssetRef } from '../projects/asset-paths.ts';
import type { ProjectStore } from '../projects/store.ts';
import {
  buildKeyframeAssemblyPlan,
  captureKeyframeSourceSnapshot,
  DEFAULT_MAX_REF_IMAGES,
  type KeyframeAssemblyPlan,
} from './agent.ts';
import { GlobalAssetStore } from './store.ts';

export interface MaterializedGlobalAssets {
  plan: KeyframeAssemblyPlan;
  assembledPrompt: string;
  materializedRefs: AssetRef[];
  materializedPaths: string[];
  gaStore: GlobalAssetStore;
}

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

/**
 * Opt-in bridge for Phase 3A:
 * - Returns null (zero side effects) when a project has no global-assets library or a node has no slots.
 * - Assembles the live prompt + reference image list (default maxRefImages = 12).
 * - Copies each hit image into <projectRoot>/assets/images/ via ProjectStore so Canvas preview and
 *   archive exports use canonical project-owned AssetRefs.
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
}): Promise<MaterializedGlobalAssets | null> {
  const { projectRoot, projectId, canvasId, nodeId, basePrompt, slots, projectStore } = params;
  if (!slots || slots.length === 0) return null;

  const gaStore = new GlobalAssetStore(projectRoot);
  if (!existsSync(gaStore.indexPath)) return null;

  const plan = await buildKeyframeAssemblyPlan(gaStore, basePrompt, slots, {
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
      source: 'imported',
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
