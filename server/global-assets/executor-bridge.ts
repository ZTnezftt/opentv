import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { CanvasDocument, CanvasNode, ModelDescriptor, ProjectMetadata } from '../../shared/types.ts';
import type { GlobalAssetSlotRef } from '../../shared/global-assets.ts';
import type { ProjectStore } from '../projects/store.ts';
import { buildKeyframeAssemblyPlan, DEFAULT_MAX_REF_IMAGES, validatePlan, type KeyframeAssemblyPlan } from './assembly.ts';
import { GlobalAssetStore } from './store.ts';
import { selectedFrame } from './review.ts';

export async function planSlots(project: ProjectMetadata | undefined, slots?: GlobalAssetSlotRef[]) {
  if (slots === undefined || (Array.isArray(slots) && !slots.length)) return;
  if (!Array.isArray(slots) || !project || project.assetSystemVersion === 1) throw new Error('Global assets require a project library.');
  for (const item of slots) {
    if (!item || !['lead', 'supporting', 'scene', 'prop', 'extra'].includes(item.slot)) throw new Error('Invalid global asset slot');
  }
  const plan = await buildKeyframeAssemblyPlan(new GlobalAssetStore(project.rootDir), '', slots);
  validatePlan(plan);
  return plan;
}

export function checkReferenceCount(count: number, model?: ModelDescriptor) {
  if (!count) return;
  const max = model?.providerKind === 'fal' || model?.providerKind === 'wavespeed' ? 1 : DEFAULT_MAX_REF_IMAGES;
  const textOnly = model?.supportedModes?.length === 1 && model.supportedModes[0] === 'text-to-image' && !model.supportsReferenceImages;
  if (textOnly || model?.supportsReferenceImages === false || count > max) {
    throw new Error('This model cannot accept all ' + count + ' reference images. Choose another model or reduce references.');
  }
}

export async function reviewMissing(project: ProjectMetadata, nodes: CanvasNode[], approvals?: Record<string, string>) {
  const issues = new Map<string, string[]>();
  const signatures: Record<string, string> = Object.create(null);
  for (const node of nodes) {
    if (node.type !== 'image' || !node.data.globalAssetSlots?.length) continue;
    const plan = await planSlots(project, node.data.globalAssetSlots);
    if (!plan?.missingImages.length || approvals?.[node.id] === plan.signature) continue;
    signatures[node.id] = plan.signature;
    for (const image of plan.missingImages) issues.set(image, [...(issues.get(image) ?? []), node.id]);
  }
  if (issues.size) throw new Error('Missing reference images. Restore them or confirm using remaining images and text for this run. Consistency may decrease. ' +
    JSON.stringify({ missing: Object.fromEntries(issues), confirmedMissingImages: signatures }));
}

export async function resolveAndMaterializeNodeGlobalAssets(params: {
  project: ProjectMetadata; canvasId: string; nodeId: string; basePrompt: string;
  plan?: KeyframeAssemblyPlan; projectStore: ProjectStore; confirmed?: string;
  direct: string[]; labels: Map<string, { label: string }>; locked: string[];
}) {
  const { plan, project, direct, locked } = params;
  if (!plan) return;
  if (plan.missingImages.length && params.confirmed !== plan.signature) {
    throw new Error('Missing reference images. Review and confirm this run: ' + plan.missingImages.join(', '));
  }
  const ga = new GlobalAssetStore(project.rootDir);
  const paths = [...new Set(direct)];
  const labels = paths.map(p => params.labels.get(p)?.label || 'canvas reference');
  checkReferenceCount(paths.length + plan.refImages.length + locked.length);
  for (const item of plan.refImages) {
    const source = ga.resolveFilePath(item.path);
    const saved = await params.projectStore.saveAssetBuffer(project.id, {
      buffer: await readFile(source), filename: path.basename(source), kind: 'image', category: 'image',
      role: 'reference', mimeType: ({ '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' } as Record<string,string>)[path.extname(source).toLowerCase()] ?? 'image/png',
      canvasId: params.canvasId, nodeId: params.nodeId, source: 'local', prompt: 'global-assets:' + item.id,
    });
    paths.push(await params.projectStore.resolveAssetAbsolutePath(project.id, saved.relativePath));
    labels.push(item.label);
  }
  for (const p of locked) {
    if (paths.includes(p)) continue;
    paths.push(p);
    labels.push((params.labels.get(p)?.label || 'character') + ' (consistency)');
  }
  const legend = labels.map((label, i) => 'Image ' + (i + 1) + ': ' + label);
  return { paths, assembledPrompt: [...legend, params.basePrompt].filter(Boolean).join('\n'),
    snapshot: plan.snapshot };
}

export function findUpstreamKeyframeTakeId(canvas: CanvasDocument, videoNodeId: string): string | undefined {
  return selectedFrame(canvas, videoNodeId)?.ref.id;
}
