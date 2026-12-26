import { connectedImageAssets, getOrderedIncomingEntries, resolveFirstLastFrameEntries } from '../../shared/node-validation.ts';
import legacy from './legacy.json' with { type: 'json' };
import type { GlobalAssetNodeSnapshot, GlobalAssetSlotRef } from '../../shared/global-assets.ts';
import type { CanvasDocument, CanvasNode } from '../../shared/types.ts';
import type { GlobalAssetIndex } from './types.ts';
import type { ProjectStore } from '../projects/store.ts';
import type { GlobalAssetStore } from './store.ts';

export function sourceVersions(index: GlobalAssetIndex, slots: GlobalAssetSlotRef[], keyframeTakeId: string,
  fallbackLooks = new Set<string>()): GlobalAssetNodeSnapshot {
  const direct = new Set<string>();
  const assets = new Set<string>();
  const looks = new Set<string>();
  for (const slot of slots) {
    const look = index.looks.find(l => l.id === slot.lookId);
    if (look) {
      looks.add(look.id);
      for (const id of [look.baseId, look.components.outfit]) {
        if (!id) continue;
        assets.add(id);
        if (!look.refImage || fallbackLooks.has(look.id)) direct.add(id);
      }
    } else {
      for (const id of [slot.assetId, slot.ensure?.baseId, slot.ensure?.outfit]) {
        if (id) { direct.add(id); assets.add(id); }
      }
    }
  }
  return {
    keyframeTakeId, directAssetIds: [...direct],
    assetVersions: Object.fromEntries(index.assets.filter(a => assets.has(a.id)).map(a => [a.id, a.version])),
    lookVersions: Object.fromEntries(index.looks.filter(l => looks.has(l.id)).map(l => [l.id, l.version])),
  };
}

export function changedSources(index: GlobalAssetIndex, snapshot: GlobalAssetNodeSnapshot, slots?: GlobalAssetSlotRef[]) {
  const direct = snapshot.directAssetIds ?? (slots?.length ? sourceVersions(index, slots, '').directAssetIds : undefined);
  const changedAssetIds = Object.entries(snapshot.assetVersions ?? {}).filter(([id, version]) =>
    (!direct || direct.includes(id)) && !index.assets.some(a => a.id === id && a.version === version)).map(([id]) => id);
  const changedLookIds = Object.entries(snapshot.lookVersions ?? {}).filter(([id, version]) =>
    !index.looks.some(l => l.id === id && l.version === version)).map(([id]) => id);
  return { changedAssetIds, changedLookIds, keyframeStale: Boolean(changedAssetIds.length || changedLookIds.length) };
}

// Use the same port, ordering and explicit role rules as the generation request.
export function selectedFrame(canvas: CanvasDocument, videoId: string) {
  const video = canvas.nodes.find(n => n.id === videoId && n.type === 'video');
  if (!video) return;
  const entries = getOrderedIncomingEntries(canvas, videoId).flatMap(({ edge, source }) => {
    const targetHandle = edge.targetHandle?.trim() || undefined;
    return (connectedImageAssets(source, 'video', targetHandle) ?? []).map(ref => ({ source, ref, targetHandle }));
  });
  for (const ref of video.data.inputAssets ?? []) entries.push({ source: video, ref, targetHandle: undefined });
  const { firstFrame } = resolveFirstLastFrameEntries(entries
    .filter(({ ref }) => ref.kind === 'image' && ref.relativePath?.trim())
    .map(entry => ({ ...entry, key: entry.ref.relativePath.trim(), role: entry.ref.role })));
  if (firstFrame?.source.type === 'image') return firstFrame;
}

export function upstreamFrame(canvas: CanvasDocument, videoId: string) {
  return selectedFrame(canvas, videoId)?.source;
}

export function needsReview(index: GlobalAssetIndex, canvas: CanvasDocument, node: CanvasNode) {
  const data = node.data;
  const output = data.outputAssets?.[0]?.id;
  if (!output) return false;
  const approval = data.globalAssetApproval?.output === output ? data.globalAssetApproval : undefined;
  if (node.type === 'image') {
    const snap = approval?.snapshot ?? data.globalAssetSnapshot;
    if (!snap) return Boolean(data.globalAssetSlots?.length && !approval);
    return changedSources(index, snap, data.globalAssetSlots).keyframeStale;
  }
  if (node.type !== 'video') return false;
  const frame = selectedFrame(canvas, node.id);
  const expected = approval ? approval.frameId : data.sourceKeyframeTakeId;
  if (!expected && !approval) return Boolean(frame?.source.data.globalAssetSlots?.length);
  return expected !== frame?.ref.id;
}

const reason = 'Global assets changed';
export function refreshNodes(index: GlobalAssetIndex, canvas: CanvasDocument, previous?: CanvasDocument) {
  const previousNodes = new Map(previous?.nodes.map(n => [n.id, n.data]));
  let changed = false;
  const nodes = canvas.nodes.map(node => {
    const data = node.data;
    const active = data.takeHistory?.[data.activeTakeIndex ?? -1];
    const output = data.outputAssets?.[0]?.id;
    const take = active?.outputAssets?.some(o => o.id === output) ? active : undefined;
    let next = data;
    const before = previousNodes.get(node.id);
    const priorId = before?.outputAssets?.[0]?.id;
    const switched = Boolean(priorId && priorId !== output);
    // Older documents only stored provenance on the node. Preserve the known
    // result when leaving it, but never assign its history to an unknown take.
    if (switched && priorId && data.takeHistory && (before?.globalAssetSnapshot || before?.sourceKeyframeTakeId)) {
      const history = data.takeHistory.map(item => {
        if (!item.outputAssets?.some(o => o.id === priorId)) return item;
        if (!item.globalAssetSnapshot && before.globalAssetSnapshot?.keyframeTakeId === priorId) {
          return { ...item, globalAssetSnapshot: before.globalAssetSnapshot };
        }
        if (!item.sourceKeyframeTakeId && before.sourceKeyframeTakeId) {
          return { ...item, sourceKeyframeTakeId: before.sourceKeyframeTakeId };
        }
        return item;
      });
      if (history.some((item, i) => item !== data.takeHistory?.[i])) next = { ...next, takeHistory: history };
    }
    if (node.type === 'image' && output && data.globalAssetSnapshot?.keyframeTakeId !== output &&
      (data.globalAssetSnapshot || take?.globalAssetSnapshot)) {
      next = { ...next, globalAssetSnapshot: take?.globalAssetSnapshot && { ...take.globalAssetSnapshot, keyframeTakeId: output } };
    }
    if (node.type === 'video' && (switched || take?.sourceKeyframeTakeId) && take?.sourceKeyframeTakeId !== data.sourceKeyframeTakeId) {
      next = { ...next, sourceKeyframeTakeId: take?.sourceKeyframeTakeId };
    }
    const stale = needsReview(index, canvas, { ...node, data: next });
    const ours = data.staleReason === reason || data.staleReason === legacy.staleReason;
    if (stale && !data.stale) next = { ...next, stale: true, staleReason: reason };
    if (!stale && ours) next = { ...next, stale: false, staleReason: undefined, staleSince: undefined };
    if (next === data) return node;
    changed = true;
    return { ...node, data: next };
  });
  return changed ? nodes : canvas.nodes;
}

export async function syncCanvasStaleFlags(store: ProjectStore, projectId: string, ga: GlobalAssetStore) {
  for (const ref of await store.listCanvases(projectId)) {
    await store.mutateCanvas(projectId, ref.id, async canvas => {
      const nodes = refreshNodes(await ga.readIndex(), canvas);
      return { patch: nodes === canvas.nodes ? {} : { nodes }, meta: undefined };
    });
  }
}

export async function keepOutput(store: ProjectStore, ga: GlobalAssetStore, projectId: string, canvasId: string, nodeId: string, outputId: string) {
  return store.mutateCanvas(projectId, canvasId, async canvas => {
    const index = await ga.readIndex();
    const node = canvas.nodes.find(n => n.id === nodeId);
    if (!node || !outputId || node.data.outputAssets?.[0]?.id !== outputId) throw new Error('The selected result has changed.');
    const approval = {
      output: outputId,
      snapshot: node.type === 'image' ? sourceVersions(index, node.data.globalAssetSlots ?? [], outputId) : undefined,
      frameId: selectedFrame(canvas, node.id)?.ref.id,
    };
    const nodes = canvas.nodes.map(n => n === node ? { ...n, data: { ...n.data, globalAssetApproval: approval } } : n);
    return { patch: { nodes }, meta: undefined };
  });
}
