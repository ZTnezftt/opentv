import { useEffect, useState } from 'react';
import { Button } from 'open-design-ui/button';
import { cn } from 'open-design-ui/cn';
import RiCheckLine from 'open-design-ui/icons/check-line';
import { getOrderedIncomingEntries } from '@shared/media-refs';
import type { CanvasNode, GlobalAssetSlotRef } from '@shared/types';
import { fetchGlobalAssets, type GlobalAssetsResponse } from '@/api/globalAssets';
import { useAppStore } from '@/store/useAppStore';
import { useI18n } from '@/store/useI18n';

export function ProjectCastPicker({ node }: { node: CanvasNode }) {
  const copy = useI18n().globalAssets;
  const projectId = useAppStore(s => s.activeProjectId);
  const canvas = useAppStore(s => s.getActiveCanvas());
  const focus = useAppStore(s => s.requestFocusNode);
  if (node.type !== 'image') {
    const images = getOrderedIncomingEntries(canvas, node.id).filter(e => e.source.type === 'image');
    const frame = images.find(e => e.edge.targetHandle === 'first_frame') ??
      images.find(e => !e.edge.targetHandle || e.edge.targetHandle === 'in');
    return frame ? <Button variant="plain" className="otv-mention-item" onClick={() => focus(frame.source.id)}>
      {copy.castFrame}
    </Button> : <div className="otv-dock-popover-empty">{copy.castNoFrame}</div>;
  }
  return projectId && <CastList key={projectId} projectId={projectId} node={node} />;
}

function CastList({ projectId, node }: { projectId: string; node: CanvasNode }) {
  const copy = useI18n().globalAssets;
  const [library, setLibrary] = useState<GlobalAssetsResponse | null>();
  const update = useAppStore(s => s.updateNode);
  const wired = useAppStore(s => s.getActiveCanvas()?.edges.some(e => e.target === node.id));
  useEffect(() => {
    let active = true;
    fetchGlobalAssets(projectId).then(value => { if (active) setLibrary(value); }, () => { if (active) setLibrary(null); });
    return () => { active = false; };
  }, [projectId]);

  if (!library) return <div className="otv-dock-popover-empty">{library === null ? copy.loadFailed : copy.castLoading}</div>;
  const slots = node.data.globalAssetSlots ?? [];
  const looks = new Map(library.looks.map(look => [look.id, look]));
  const characters = library.assets.filter(asset => asset.tier === 'character');
  const owner = (s: GlobalAssetSlotRef) => s.lookId ? looks.get(s.lookId)?.baseId : s.assetId ?? s.ensure?.baseId;
  const save = (next: GlobalAssetSlotRef[]) => {
    const clearMode = !next.length && node.data.mode === 'image-to-image' && !wired &&
      !node.data.inputAssets?.some(ref => ref.kind === 'image');
    update(node.id, { globalAssetSlots: next, ...(clearMode && { mode: 'text-to-image' }) }, true, true);
  };
  return <>
    <div className="otv-dock-popover-empty">{characters.length ? copy.castHint : copy.castEmpty}</div>
    {slots.map((s, index) => (s.slot === 'lead' || s.slot === 'supporting') && !s.inlineText &&
      !characters.some(c => c.id === owner(s)) && <Button key={index} variant="plain" className="otv-mention-item"
        onClick={() => save(slots.filter(item => item !== s))}>{copy.castUnresolved} · {s.lookId || s.assetId || s.ensure?.baseId}</Button>)}
    {characters.map(character => {
      const current = slots.find(s => owner(s) === character.id);
      const options = [undefined, ...library.looks.filter(l => l.baseId === character.id)];
      return options.map(look => {
        const id = look ? 'project-look-' + look.id : 'project-character-' + character.id;
        const selected = Boolean(current && (look ? current.lookId === look.id : current.assetId === character.id));
        const choose = () => {
          const slot = current?.slot ?? (slots.some(s => s.slot === 'lead') ? 'supporting' : 'lead');
          const binding = look ? { slot, lookId: look.id } : { slot, assetId: character.id };
          if (!current) save([...slots, binding]);
          else save(slots.flatMap(item => item === current ? (selected ? [] : [binding]) : [item]));
        };
        return <Button key={id} type="button" variant="plain" data-testid={id} aria-pressed={selected}
          className={cn('otv-mention-item', selected && 'active')} onClick={choose}>
          <div className="otv-dock-preset-item-body">
            <div style={{ minWidth: 0 }}>
              <div>{character.name} · {look?.name ?? copy.castBase}</div>
              <span className="otv-subtle" style={{ fontSize: 'var(--od-text-xs)' }}>
                {(look?.description ?? character.anchorPrompt ?? character.description).slice(0, 96)}
              </span>
            </div>
          </div>
          {selected && <RiCheckLine size={13} aria-hidden="true" />}
        </Button>;
      });
    })}
  </>;
}
