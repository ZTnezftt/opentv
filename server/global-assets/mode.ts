import { existsSync } from 'node:fs';
import path from 'node:path';
import type { CanvasDocument, ProjectMetadata } from '../../shared/types.ts';
import { readProjectFile } from '../projects/schema.ts';
import { GlobalAssetStore } from './store.ts';

// Filter the execution view after revision calculation. A read must not rewrite
// legacy locks, and planning, media checks and rendering must see the same cast.
export function projectCanvas(project: ProjectMetadata, canvas: CanvasDocument): CanvasDocument {
  const lock = canvas.consistencyLock;
  if (project.assetSystemVersion !== 2 || !lock?.characterIds?.length) return canvas;
  return { ...canvas, consistencyLock: { ...lock, characterIds: [] } };
}

// Infer once for an unversioned project. Reading alone must not create a library.
export async function resolveAssetMode(project: ProjectMetadata): Promise<ProjectMetadata> {
  if (project.assetSystemVersion !== undefined) return project;
  const index = await new GlobalAssetStore(project.rootDir).readIndex();
  if (index.assets.some(a => a?.id && a.tier) || index.looks.some(l => l?.id && l.baseId)) {
    return { ...project, assetSystemVersion: 2 };
  }
  return { ...project, assetSystemVersion: await hasBindings(project) ? 2 : 1 };
}

export const missingIndexMessage = 'The project has global asset bindings but the library index is missing. Restore the index before editing the library.';

export async function missingLibrary(project: ProjectMetadata) {
  return !existsSync(new GlobalAssetStore(project.rootDir).indexPath) && await hasBindings(project);
}

async function hasBindings(project: ProjectMetadata) {
  for (const ref of project.canvases ?? []) {
    if (!ref.file || !/^canvases\/[^/\\]+\.json$/.test(ref.file)) continue;
    try {
      const canvas = await readProjectFile('canvas', path.join(project.rootDir, ref.file));
      if (canvas.nodes?.some(n => n.data?.globalAssetSlots?.some(s => s.lookId || s.assetId || s.ensure?.baseId)
        || Object.keys(n.data?.globalAssetSnapshot?.assetVersions ?? {}).length
        || Object.keys(n.data?.globalAssetSnapshot?.lookVersions ?? {}).length)) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return false;
}
