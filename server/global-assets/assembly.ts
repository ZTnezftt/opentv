import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import type { GlobalAssetNodeSnapshot, GlobalAssetSlotRef } from '../../shared/global-assets.ts';
import type { GlobalAssetStore } from './store.ts';
import type { GlobalAsset, GlobalLook } from './types.ts';
import { sourceVersions } from './review.ts';

export function lookPrompt(base: GlobalAsset | undefined, outfit: GlobalAsset | undefined,
  look: Pick<GlobalLook, 'description' | 'components'>): string {
  const parts = [base?.anchorPrompt || base?.description, outfit?.anchorPrompt || outfit?.description,
    look.description, look.components.makeup];
  return [...new Set(parts.map(part => part?.trim()).filter(Boolean))].join(', ');
}

export type KeyframeSlotInput = GlobalAssetSlotRef;
type Slot = KeyframeSlotInput['slot'];
export interface KeyframeAssemblyPlan {
  promptSegments: string[];
  refImages: Array<{ slot: Slot; id: string; path: string; label: string }>;
  textOnlyItems: Array<{ slot: Slot; id?: string; reason: 'no_image' | 'truncated_by_limit' | 'inline'; text: string }>;
  staleLookIds: string[];
  missingIds: string[];
  missingImages: string[];
  errors: string[];
  snapshot: GlobalAssetNodeSnapshot;
  signature: string;
}

const priority = { lead: 0, scene: 1, supporting: 2, prop: 3, extra: 4 };
export const DEFAULT_MAX_REF_IMAGES = 12;

export function slotIssue(item: KeyframeSlotInput) {
  if ((item.lookId || item.assetId || item.ensure) && item.inlineText?.trim()) {
    return 'Move inlineText into the shot prompt or a separate text slot: ' + (item.lookId || item.assetId || item.slot) + ' — ' + item.inlineText;
  }
  if (item.lookId && item.assetId) return 'Use separate slots for lookId and assetId.';
  if (!item.lookId && !item.assetId && !item.ensure && !item.inlineText?.trim()) return 'Empty global asset slot.';
}

export async function buildKeyframeAssemblyPlan(store: GlobalAssetStore, shotPrompt: string, slots: KeyframeSlotInput[],
  options?: { maxRefImages?: number; stylePrompt?: string }): Promise<KeyframeAssemblyPlan> {
  const index = await store.readIndex();
  const assets = new Map(index.assets.map(a => [a.id, a]));
  const looks = new Map(index.looks.map(l => [l.id, l]));
  const stale = new Set(store.computeDerivedRelations(index).staleLookIds);
  const fallback = new Set<string>();
  const segments = new Set<string>();
  const plan: KeyframeAssemblyPlan = {
    refImages: [], promptSegments: [], textOnlyItems: [], missingIds: [], staleLookIds: [], missingImages: [],
    errors: [], snapshot: sourceVersions(index, [], ''), signature: '',
  };
  const seen = new Set<string>();
  const add = (slot: Slot, id: string, file: string | undefined, label: string, text: string) => {
    if (!file) return false;
    if (!statSync(store.resolveFilePath(file), { throwIfNoEntry: false })?.isFile()) {
      plan.missingImages.push(label + ' (' + file + ')');
      return false;
    }
    if (seen.has(file)) {
      const prior = plan.refImages.find(item => item.path === file);
      if (prior && !prior.label.includes(label)) prior.label += ' / ' + label;
      return true;
    }
    seen.add(file);
    if (plan.refImages.length >= (options?.maxRefImages ?? DEFAULT_MAX_REF_IMAGES)) {
      plan.textOnlyItems.push({ slot, id, reason: 'truncated_by_limit', text });
      plan.errors.push('Reference limit exceeded: ' + label);
    } else plan.refImages.push({ slot, id, path: file, label });
    return true;
  };
  if (options?.stylePrompt?.trim()) segments.add(options.stylePrompt.trim());
  const ordered = [...slots].sort((a, b) => priority[a.slot] - priority[b.slot]);
  const dressed = new Set(ordered.flatMap(s => {
    const l = s.lookId && looks.get(s.lookId);
    return l && l.refImage && statSync(store.resolveFilePath(l.refImage), { throwIfNoEntry: false })?.isFile() ? [l.baseId] : [];
  }));
  for (const item of ordered) {
    const { slot, lookId, assetId, ensure } = item;
    const issue = slotIssue(item);
    if (issue) plan.errors.push(issue);
    const look = lookId ? looks.get(lookId) : undefined;
    if (lookId && !look) { plan.missingIds.push(lookId); continue; }
    if (look && stale.has(look.id)) plan.staleLookIds.push(look.id);
    const baseId = look?.baseId ?? assetId ?? ensure?.baseId;
    if (!baseId) {
      if (item.inlineText?.trim()) {
        const text = item.inlineText.trim();
        segments.add(text);
        plan.textOnlyItems.push({ slot, text, reason: 'inline' });
      }
      continue;
    }
    const base = assets.get(baseId);
    if (!base) { plan.missingIds.push(baseId); continue; }
    const outfitId = look ? look.components.outfit : ensure?.outfit;
    const outfit = outfitId ? assets.get(outfitId) : undefined;
    if (outfitId && !outfit) { plan.missingIds.push(outfitId); continue; }
    const spec = look ?? (ensure && { description: ensure.description, components: { base: baseId, makeup: ensure.makeup } });
    const text = spec ? lookPrompt(base, outfit, spec) : base.anchorPrompt || base.description;
    const id = look?.id ?? baseId;
    const name = look?.name ?? ensure?.name;
    const label = name ? [base.name, name].join(' / ') : base.name;
    if (text) segments.add(label + ': ' + text);
    if (look && add(slot, id, look.refImage, label + ' (appearance)', text)) continue;
    if (look) fallback.add(look.id);
    let hasImage = false;
    for (const source of [base, outfit]) {
      if (!source || (source === base && spec && dressed.has(baseId))) continue;
      const role = source.tier === 'character' ? 'identity only' : source === outfit ? 'wardrobe' : source.tier;
      if (add(slot, source.id, source.refImages[0]?.path, source.name + ' (' + role + ')', text)) hasImage = true;
    }
    if (!hasImage) {
      plan.textOnlyItems.push({ slot, id, reason: 'no_image', text });
      if (!text?.trim()) plan.errors.push('No usable reference or description: ' + label);
    }
  }
  plan.promptSegments = [...segments];
  if (shotPrompt.trim()) plan.promptSegments.push(shotPrompt.trim());
  plan.snapshot = { ...sourceVersions(index, ordered, '', fallback), referenceIds: plan.refImages.map(i => i.id),
    missingImages: [...plan.missingImages] };
  plan.signature = createHash('sha256').update(JSON.stringify([store.rootDir, slots, plan.snapshot, plan.refImages])).digest('hex');
  return plan;
}

export function validatePlan(plan: KeyframeAssemblyPlan) {
  if (plan.missingIds.length) throw new Error('Missing global asset bindings: ' + plan.missingIds.join(', '));
  if (plan.errors.length) throw new Error(plan.errors.join('\n'));
}
