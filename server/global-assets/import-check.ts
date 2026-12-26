import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import type { CanvasDocument, ProjectMetadata } from '../../shared/types.ts';
import type { GlobalAssetIndex } from './types.ts';
import { GlobalAssetStore } from './store.ts';
import { buildKeyframeAssemblyPlan } from './assembly.ts';

export async function checkCanvasLibrary(target: ProjectMetadata, source: ProjectMetadata, canvas: CanvasDocument,
  read: (path: string) => Promise<Buffer | undefined>) {
  const nodes = canvas.nodes.filter(n => n.data.globalAssetSlots?.some(s => s.assetId || s.lookId || s.ensure) ||
    n.data.globalAssetSnapshot || n.data.takeHistory?.some(t => t.globalAssetSnapshot));
  if (!nodes.length) return;
  const labels = nodes.map(n => n.data.label || n.id).join(', ');
  const reject = (detail: string) => new Error('Canvas library conflict. Import the full project or rebind these nodes: ' + labels + ' — ' + detail);
  if (!source.id || source.id !== target.id || target.assetSystemVersion !== 2 ||
    (canvas.projectId && canvas.projectId !== source.id)) throw reject('different or unknown project');
  const bytes = await read('global-assets/index.json');
  if (!bytes) throw reject('missing source index');
  const original: GlobalAssetIndex = JSON.parse(bytes.toString('utf8'));
  const store = new GlobalAssetStore(target.rootDir);
  const current = await store.readIndex();
  const files = new Set<string>();
  const assets = new Set<string>();
  const looks = new Set<string>();
  for (const { data } of nodes) {
    const slots = data.globalAssetSlots ?? [];
    const plan = await buildKeyframeAssemblyPlan(store, '', slots);
    if (plan.missingImages.length) throw reject(plan.missingImages.join(', '));
    for (const s of slots) {
      if (s.assetId) assets.add(s.assetId);
      if (s.lookId) looks.add(s.lookId);
      if (s.ensure) assets.add(s.ensure.baseId);
      if (s.ensure?.outfit) assets.add(s.ensure.outfit);
    }
    for (const snap of [data.globalAssetSnapshot, ...data.takeHistory?.map(t => t.globalAssetSnapshot) ?? []]) {
      for (const id of Object.keys(snap?.assetVersions ?? {})) assets.add(id);
      for (const id of Object.keys(snap?.lookVersions ?? {})) looks.add(id);
    }
  }
  for (const id of looks) {
    const look = current.looks.find(l => l.id === id);
    if (!look || !isDeepStrictEqual(look, original.looks.find(l => l.id === id))) throw reject(id);
    if (look.refImage) files.add(look.refImage);
    assets.add(look.baseId);
    if (look.components.outfit) assets.add(look.components.outfit);
  }
  for (const id of assets) {
    const asset = current.assets.find(a => a.id === id);
    if (!asset || !isDeepStrictEqual(asset, original.assets.find(a => a.id === id))) throw reject(id);
    for (const ref of asset.refImages) files.add(ref.path);
  }
  for (const file of files) {
    const data = await read('global-assets/files/' + file);
    if (!data || !data.equals(await readFile(store.resolveFilePath(file)))) throw reject(file);
  }
}
