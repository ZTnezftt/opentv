import { useAppStore } from '../store/useAppStore';
import { useI18n } from '../store/useI18n';
import { GlobalAssetsView } from '../components/library/GlobalAssetsView';

export function GlobalAssetsPage() {
  const project = useAppStore(s => s.getActiveProject());
  const t = useI18n();
  return project?.assetSystemVersion === 1 ? <p>{t.globalAssets.legacy}</p> : <GlobalAssetsView key={project?.id} />;
}

export default GlobalAssetsPage;
