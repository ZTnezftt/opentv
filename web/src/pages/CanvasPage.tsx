import { useEffect, useRef } from 'react';
import { useAppStore } from '../store/useAppStore';
import { useI18n } from '../store/useI18n';
import { useLocation, useNavigationType } from 'react-router';
import { CanvasWorkspace } from '../components/canvas/CanvasWorkspace';
import { TemplateQuickEdit } from '../components/canvas/TemplateQuickEdit';

export function CanvasPage() {
  const location = useLocation();
  const navigation = useNavigationType();
  const canvas = useAppStore(s => s.getActiveCanvas());
  const handled = useRef<string | null>(null);
  const t = useI18n();
  useEffect(() => {
    const target = location.state?.assetFocus;
    if (navigation !== 'PUSH' || !target || !canvas || handled.current === location.key ||
        target.projectId !== canvas.projectId || target.canvasId !== canvas.id) return;
    handled.current = location.key;
    const store = useAppStore.getState();
    if (canvas.nodes.some(n => n.id === target.nodeId)) store.requestFocusNode(target.nodeId);
    else store.pushToast(t.globalAssets.absent, 'warning');
  }, [canvas, location, navigation, t]);
  // Only the original remix navigation should offer guidance, never reload or Back.
  const showQuickEdit = navigation === 'PUSH' && location.state?.remixedTemplateId === 'tpl-comic-changan-16x9';
  return (
    <>
      {showQuickEdit && <TemplateQuickEdit key={location.key} />}
      <CanvasWorkspace />
    </>
  );
}

export default CanvasPage;
