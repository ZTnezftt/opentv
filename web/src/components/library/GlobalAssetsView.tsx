import { use, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { Button } from 'open-design-ui/button';
import { cn } from 'open-design-ui/cn';
import { IconButton } from 'open-design-ui/icon-button';
import { Tabs, TabsIndicator, TabsList, TabsTrigger } from 'open-design-ui/tabs';
import RiAddLine from 'open-design-ui/icons/add-line';
import RiBox3Line from 'open-design-ui/icons/box-3-line';
import RiCheckLine from 'open-design-ui/icons/check-line';
import RiCloseLine from 'open-design-ui/icons/close-line';
import RiCompass3Line from 'open-design-ui/icons/compass-3-line';
import RiDeleteBinLine from 'open-design-ui/icons/delete-bin-line';
import RiImageLine from 'open-design-ui/icons/image-line';
import RiRefreshLine from 'open-design-ui/icons/refresh-line';
import RiSearchLine from 'open-design-ui/icons/search-line';
import RiStackLine from 'open-design-ui/icons/stack-line';
import RiUpload2Line from 'open-design-ui/icons/upload-2-line';
import RiUserLine from 'open-design-ui/icons/user-line';
import { useNavigate, useParams } from 'react-router';
import { apiFetch, apiUrl } from '../../api/transport';
import { PortalContainer } from '../../productRoot';
import { buildWorkspacePath } from '../../router/paths';
import { useAppStore } from '../../store/useAppStore';
import { LazyStyle } from '../common/LazyStyle';
import globalAssetsCss from './global-assets.css?inline';

type AssetTier = 'character' | 'prop' | 'scene';

interface RefImage {
  path: string;
  label?: string;
}

interface GlobalAsset {
  id: string;
  tier: AssetTier;
  subKind?: string;
  roleLevel?: string;
  name: string;
  aliases?: string[];
  description: string;
  anchorPrompt?: string;
  refImages: RefImage[];
  source: string;
  version: number;
  updatedAt: string;
}

interface LookComponents {
  base: string;
  outfit?: string;
  makeup?: string;
}

interface GlobalLook {
  id: string;
  baseId: string;
  role: string;
  name: string;
  description: string;
  components: LookComponents;
  key: string;
  refImage?: string;
  scope: 'global' | 'episode';
  status: 'draft' | 'confirmed';
  isDefault?: boolean;
  parentVersions?: Record<string, number>;
  version: number;
  updatedAt: string;
}

interface GlobalAssetDerived {
  looksByBase: Record<string, string[]>;
  looksByOutfit: Record<string, string[]>;
  aliasToAssetIds: Record<string, string[]>;
  staleLookIds: string[];
  missingFiles: string[];
  untrackedFiles: string[];
  rebuiltAt: string;
}

interface LibrarySnapshot {
  ok: boolean;
  projectId: string;
  assets: GlobalAsset[];
  looks: GlobalLook[];
  derived: GlobalAssetDerived;
}

const TIER_LABELS: Record<AssetTier, string> = {
  character: '角色',
  prop: '道具',
  scene: '场景',
};

const EMPTY_DERIVED: GlobalAssetDerived = {
  looksByBase: {},
  looksByOutfit: {},
  aliasToAssetIds: {},
  staleLookIds: [],
  missingFiles: [],
  untrackedFiles: [],
  rebuiltAt: '',
};

function baseEndpoint(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/global-assets`;
}

function assetFileUrl(projectId: string, filePath: string): string {
  return apiUrl(`${baseEndpoint(projectId)}/file?path=${encodeURIComponent(filePath)}`);
}

async function readJson<T>(res: Response): Promise<T> {
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data;
}

function tierIcon(tier: AssetTier, size = 14) {
  if (tier === 'character') return <RiUserLine size={size} aria-hidden="true" />;
  if (tier === 'prop') return <RiBox3Line size={size} aria-hidden="true" />;
  return <RiCompass3Line size={size} aria-hidden="true" />;
}

function monogramText(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '?';
  return trimmed.slice(0, 1).toUpperCase();
}

function parseAliasesInput(raw: string): string[] | undefined {
  const list = raw
    .split(/[,，、]/)
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length > 0 ? Array.from(new Set(list)) : undefined;
}

function makeLookKey(baseId: string, name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]/g, '')
    .slice(0, 24);
  return `${baseId}:${slug || 'look'}:${Date.now().toString(36)}`;
}

export function GlobalAssetsView() {
  const { projectId: routeProjectId } = useParams<{ projectId: string }>();
  const navigate = useNavigate();
  const activeProjectId = useAppStore((s) => s.activeProjectId);
  const selectNode = useAppStore((s) => s.selectNode);
  const pushToast = useAppStore((s) => s.pushToast);
  const portal = use(PortalContainer);

  const projectId = routeProjectId ?? activeProjectId ?? '';

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [assets, setAssets] = useState<GlobalAsset[]>([]);
  const [looks, setLooks] = useState<GlobalLook[]>([]);
  const [derived, setDerived] = useState<GlobalAssetDerived>(EMPTY_DERIVED);
  const [usage, setUsage] = useState<{
    usageByAssetId: Record<string, Array<{
      canvasId: string;
      canvasName: string;
      nodeId: string;
      label: string;
      nodeType: string;
      hasOutput: boolean;
      stale: boolean;
    }>>;
    usageByLookId: Record<string, Array<{
      canvasId: string;
      canvasName: string;
      nodeId: string;
      label: string;
      nodeType: string;
      hasOutput: boolean;
      stale: boolean;
    }>>;
    staleNodeCount: number;
  }>({ usageByAssetId: {}, usageByLookId: {}, staleNodeCount: 0 });

  const [tierFilter, setTierFilter] = useState<'all' | AssetTier>('all');
  const [query, setQuery] = useState('');
  const [onlyOutdated, setOnlyOutdated] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);

  // Create modal state
  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [newTier, setNewTier] = useState<AssetTier>('character');
  const [newName, setNewName] = useState('');
  const [newAliases, setNewAliases] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [newAnchorPrompt, setNewAnchorPrompt] = useState('');

  // Drawer editing state
  const [draftName, setDraftName] = useState('');
  const [draftAliases, setDraftAliases] = useState('');
  const [draftDescription, setDraftDescription] = useState('');
  const [draftAnchorPrompt, setDraftAnchorPrompt] = useState('');
  const [savingAsset, setSavingAsset] = useState(false);
  const [uploadingImage, setUploadingImage] = useState(false);
  const [activeImageIdx, setActiveImageIdx] = useState(0);
  const [confirmDeleteAsset, setConfirmDeleteAsset] = useState(false);
  const [deletingAsset, setDeletingAsset] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Look creation state inside drawer
  const [lookFormOpen, setLookFormOpen] = useState(false);
  const [lookName, setLookName] = useState('');
  const [lookDescription, setLookDescription] = useState('');
  const [lookRole, setLookRole] = useState<'outfit' | 'state'>('outfit');
  const [savingLook, setSavingLook] = useState(false);
  const [busyLookId, setBusyLookId] = useState<string | null>(null);

  const fetchLibrary = useCallback(async (silent = false) => {
    if (!projectId) return;
    if (!silent) {
      setLoading(true);
      setLoadError(null);
    }
    try {
      const [res, usageRes] = await Promise.all([
        apiFetch(baseEndpoint(projectId)),
        apiFetch(`${baseEndpoint(projectId)}/usage`).catch(() => null),
      ]);
      const data = await readJson<LibrarySnapshot>(res);
      setAssets(Array.isArray(data.assets) ? data.assets : []);
      setLooks(Array.isArray(data.looks) ? data.looks : []);
      setDerived(data.derived ?? EMPTY_DERIVED);
      if (usageRes && usageRes.ok) {
        const usageData = await usageRes.json().catch(() => null);
        if (usageData && typeof usageData === 'object') {
          setUsage({
            usageByAssetId: usageData.usageByAssetId ?? {},
            usageByLookId: usageData.usageByLookId ?? {},
            staleNodeCount: Number(usageData.staleNodeCount ?? 0),
          });
        }
      }
      setLoadError(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '加载项目资产库失败';
      if (!silent) {
        setLoadError(msg);
      } else {
        pushToast(msg, 'error');
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }, [projectId, pushToast]);

  useEffect(() => {
    setSelectedId(null);
    setConfirmDeleteAsset(false);
    setLookFormOpen(false);
    void fetchLibrary();
  }, [fetchLibrary]);

  const staleLookIdSet = useMemo(() => new Set(derived.staleLookIds ?? []), [derived.staleLookIds]);
  const missingFileSet = useMemo(() => new Set(derived.missingFiles ?? []), [derived.missingFiles]);

  const looksByAssetId = useMemo(() => {
    const map = new Map<string, GlobalLook[]>();
    for (const look of looks) {
      const list = map.get(look.baseId) ?? [];
      list.push(look);
      map.set(look.baseId, list);
    }
    return map;
  }, [looks]);

  const isAssetOutdated = useCallback(
    (asset: GlobalAsset): boolean => {
      if (asset.refImages.some((img) => missingFileSet.has(img.path))) {
        return true;
      }
      const assetLooks = looksByAssetId.get(asset.id) ?? [];
      return assetLooks.some((look) => staleLookIdSet.has(look.id));
    },
    [looksByAssetId, missingFileSet, staleLookIdSet],
  );

  const outdatedCount = useMemo(
    () => assets.filter((a) => isAssetOutdated(a)).length,
    [assets, isAssetOutdated],
  );

  useEffect(() => {
    if (outdatedCount === 0 && onlyOutdated) {
      setOnlyOutdated(false);
    }
  }, [outdatedCount, onlyOutdated]);

  const counts = useMemo(
    () => ({
      all: assets.length,
      character: assets.filter((a) => a.tier === 'character').length,
      prop: assets.filter((a) => a.tier === 'prop').length,
      scene: assets.filter((a) => a.tier === 'scene').length,
    }),
    [assets],
  );

  const filteredAssets = useMemo(() => {
    const q = query.trim().toLowerCase();
    return assets.filter((asset) => {
      if (tierFilter !== 'all' && asset.tier !== tierFilter) return false;
      if (onlyOutdated && !isAssetOutdated(asset)) return false;
      if (!q) return true;
      return (
        asset.name.toLowerCase().includes(q) ||
        asset.description.toLowerCase().includes(q) ||
        (asset.aliases ?? []).some((a) => a.toLowerCase().includes(q))
      );
    });
  }, [assets, tierFilter, onlyOutdated, query, isAssetOutdated]);

  const selectedAsset = useMemo(
    () => assets.find((a) => a.id === selectedId) ?? null,
    [assets, selectedId],
  );

  const selectedLooks = useMemo(
    () => (selectedAsset ? (looksByAssetId.get(selectedAsset.id) ?? []) : []),
    [looksByAssetId, selectedAsset],
  );

  useEffect(() => {
    if (!selectedAsset) return;
    setDraftName(selectedAsset.name);
    setDraftAliases((selectedAsset.aliases ?? []).join('、'));
    setDraftDescription(selectedAsset.description);
    setDraftAnchorPrompt(selectedAsset.anchorPrompt ?? '');
    setActiveImageIdx(0);
    setConfirmDeleteAsset(false);
    setLookFormOpen(false);
    setLookName('');
    setLookDescription('');
    setLookRole(selectedAsset.tier === 'scene' ? 'state' : 'outfit');
  }, [selectedAsset?.id]);

  const handleCheckAssets = async () => {
    if (!projectId || checking) return;
    setChecking(true);
    try {
      const res = await apiFetch(`${baseEndpoint(projectId)}/reconcile`, {
        method: 'POST',
      });
      await readJson(res);
      await fetchLibrary(true);
      pushToast('已完成资产检查', 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : '检查资产失败', 'error');
    } finally {
      setChecking(false);
    }
  };

  const handleCreateAsset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!projectId || !newName.trim() || creating) return;
    setCreating(true);
    try {
      const res = await apiFetch(`${baseEndpoint(projectId)}/assets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tier: newTier,
          name: newName.trim(),
          aliases: parseAliasesInput(newAliases),
          description: newDescription.trim(),
          anchorPrompt: newAnchorPrompt.trim() || undefined,
        }),
      });
      const data = await readJson<{ ok: boolean; asset?: GlobalAsset }>(res);
      await fetchLibrary(true);
      if (data.asset?.id) {
        setSelectedId(data.asset.id);
      }
      setCreateOpen(false);
      setNewName('');
      setNewAliases('');
      setNewDescription('');
      setNewAnchorPrompt('');
      pushToast('已新建资产', 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : '新建资产失败', 'error');
    } finally {
      setCreating(false);
    }
  };

  const handleSaveAsset = async () => {
    if (!projectId || !selectedAsset || !draftName.trim() || savingAsset) return;
    setSavingAsset(true);
    try {
      const res = await apiFetch(`${baseEndpoint(projectId)}/assets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: selectedAsset.id,
          tier: selectedAsset.tier,
          subKind: selectedAsset.subKind,
          roleLevel: selectedAsset.roleLevel,
          name: draftName.trim(),
          aliases: parseAliasesInput(draftAliases),
          description: draftDescription.trim(),
          anchorPrompt: draftAnchorPrompt.trim() || undefined,
        }),
      });
      await readJson(res);
      await fetchLibrary(true);
      pushToast('已保存修改', 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : '保存失败', 'error');
    } finally {
      setSavingAsset(false);
    }
  };

  const handleUploadImage = async (file: File) => {
    if (!projectId || !selectedAsset || uploadingImage) return;
    setUploadingImage(true);
    try {
      const form = new FormData();
      form.append('file', file);
      const res = await apiFetch(
        `${baseEndpoint(projectId)}/assets/${encodeURIComponent(selectedAsset.id)}/image`,
        {
          method: 'POST',
          body: form,
        },
      );
      const data = await readJson<{
        ok: boolean;
        asset?: GlobalAsset;
        derived?: GlobalAssetDerived;
      }>(res);
      if (data.asset) {
        setAssets((prev) => prev.map((item) => (item.id === data.asset!.id ? data.asset! : item)));
        setActiveImageIdx(Math.max(0, data.asset.refImages.length - 1));
      } else {
        await fetchLibrary(true);
      }
      if (data.derived) setDerived(data.derived);
      pushToast('图片已上传', 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : '上传图片失败', 'error');
    } finally {
      setUploadingImage(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleDeleteAsset = async () => {
    if (!projectId || !selectedAsset || deletingAsset) return;
    setDeletingAsset(true);
    try {
      const res = await apiFetch(
        `${baseEndpoint(projectId)}/assets/${encodeURIComponent(selectedAsset.id)}`,
        { method: 'DELETE' },
      );
      await readJson(res);
      setSelectedId(null);
      setConfirmDeleteAsset(false);
      await fetchLibrary(true);
      pushToast('已删除资产', 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : '删除失败', 'error');
    } finally {
      setDeletingAsset(false);
    }
  };

  const handleCreateLook = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!projectId || !selectedAsset || !lookName.trim() || savingLook) return;
    setSavingLook(true);
    try {
      const res = await apiFetch(`${baseEndpoint(projectId)}/looks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baseId: selectedAsset.id,
          role: selectedAsset.tier === 'scene' ? 'state' : lookRole,
          name: lookName.trim(),
          description: lookDescription.trim(),
          key: makeLookKey(selectedAsset.id, lookName),
          components: { base: selectedAsset.id },
          scope: 'global',
          status: 'draft',
          isDefault: selectedLooks.length === 0,
        }),
      });
      await readJson(res);
      await fetchLibrary(true);
      setLookName('');
      setLookDescription('');
      setLookFormOpen(false);
      pushToast(selectedAsset.tier === 'scene' ? '已新增场景状态' : '已新增造型', 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : '新增失败', 'error');
    } finally {
      setSavingLook(false);
    }
  };

  const handleUpdateLook = async (look: GlobalLook, patch: { status?: 'draft' | 'confirmed'; isDefault?: boolean }) => {
    if (!projectId || busyLookId) return;
    setBusyLookId(look.id);
    try {
      const res = await apiFetch(`${baseEndpoint(projectId)}/looks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: look.id,
          baseId: look.baseId,
          role: look.role,
          name: look.name,
          description: look.description,
          key: look.key,
          components: look.components,
          scope: look.scope,
          status: patch.status ?? look.status,
          isDefault: patch.isDefault ?? look.isDefault,
        }),
      });
      await readJson(res);
      await fetchLibrary(true);
      pushToast(patch.isDefault ? '已设为默认' : '已定稿', 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : '更新失败', 'error');
    } finally {
      setBusyLookId(null);
    }
  };

  const handleAcknowledgeLook = async (look: GlobalLook) => {
    if (!projectId || busyLookId) return;
    setBusyLookId(look.id);
    try {
      const res = await apiFetch(
        `${baseEndpoint(projectId)}/looks/${encodeURIComponent(look.id)}/acknowledge`,
        { method: 'POST' },
      );
      await readJson(res);
      await fetchLibrary(true);
      pushToast(`已确认沿用「${look.name}」旧图`, 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : '操作失败', 'error');
    } finally {
      setBusyLookId(null);
    }
  };

  const handleDeleteLook = async (lookId: string) => {
    if (!projectId || busyLookId) return;
    setBusyLookId(lookId);
    try {
      const res = await apiFetch(`${baseEndpoint(projectId)}/looks/${encodeURIComponent(lookId)}`, {
        method: 'DELETE',
      });
      await readJson(res);
      await fetchLibrary(true);
      pushToast('已删除', 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : '删除失败', 'error');
    } finally {
      setBusyLookId(null);
    }
  };

  const openCreateModal = () => {
    setNewTier(tierFilter === 'all' ? 'character' : tierFilter);
    setCreateOpen(true);
  };

  const drawerPreviewImg = selectedAsset?.refImages[activeImageIdx] ?? selectedAsset?.refImages[0] ?? null;

  return (
    <div className="otv-library-root" data-testid="global-assets-view">
      <LazyStyle id="otv-global-assets" css={globalAssetsCss} />

      <div className="otv-library-main">
        <div className="otv-library-header">
          <div className="otv-library-title-group">
            <h1 className="otv-library-title">项目资产库</h1>
            <div className="otv-library-subtitle">
              统一管理全剧角色、道具与场景参考，保持跨集视觉一致性
            </div>
          </div>
          <div className="otv-library-header-actions">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              loading={checking}
              icon={<RiRefreshLine size={14} aria-hidden="true" />}
              data-testid="library-check-btn"
              onClick={() => void handleCheckAssets()}
            >
              检查资产
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              icon={<RiAddLine size={14} aria-hidden="true" />}
              data-testid="library-new-btn"
              onClick={openCreateModal}
            >
              新建
            </Button>
          </div>
        </div>

        <div className="otv-library-toolbar">
          <Tabs
            variant="pill"
            size="sm"
            value={tierFilter}
            onValueChange={(value) => setTierFilter(value as typeof tierFilter)}
            className="otv-od-tabs-scroll"
          >
            <TabsList aria-label="项目资产分类">
              <TabsIndicator />
              {(
                [
                  { id: 'all', label: '全部', count: counts.all },
                  { id: 'character', label: '角色', count: counts.character },
                  { id: 'prop', label: '道具', count: counts.prop },
                  { id: 'scene', label: '场景', count: counts.scene },
                ] as const
              ).map((tab) => (
                <TabsTrigger key={tab.id} value={tab.id}>
                  <span>{tab.label}</span>
                  <span className="otv-pill-count">{tab.count}</span>
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>

          <div className="otv-library-toolbar-right">
            {outdatedCount > 0 && (
              <button
                type="button"
                className={cn('otv-library-stale-pill', onlyOutdated && 'is-active')}
                aria-pressed={onlyOutdated}
                data-testid="library-outdated-filter"
                onClick={() => setOnlyOutdated((v) => !v)}
              >
                <span className="otv-library-stale-dot" aria-hidden="true" />
                <span>只看待更新</span>
                <span className="otv-pill-count">{outdatedCount}</span>
              </button>
            )}

            <div className="otv-search-wrap" style={{ width: 'min(220px, 100%)' }}>
              <RiSearchLine size={14} className="otv-subtle" aria-hidden="true" />
              <input
                type="text"
                placeholder="搜索名称或别名…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
          </div>
        </div>

        {loading ? (
          <div className="otv-library-empty">
            <div className="otv-library-empty-desc">正在加载项目资产…</div>
          </div>
        ) : loadError ? (
          <div className="otv-library-empty">
            <div className="otv-library-empty-icon">
              <RiImageLine size={20} aria-hidden="true" />
            </div>
            <p className="otv-library-empty-title">资产库暂时无法加载</p>
            <p className="otv-library-empty-desc">{loadError}</p>
            <Button type="button" variant="secondary" size="sm" onClick={() => void fetchLibrary()}>
              重试
            </Button>
          </div>
        ) : assets.length === 0 ? (
          <div className="otv-library-empty" data-testid="library-empty-state">
            <div className="otv-library-empty-icon">
              <RiStackLine size={20} aria-hidden="true" />
            </div>
            <p className="otv-library-empty-title">还没有项目资产</p>
            <p className="otv-library-empty-desc">
              先新建核心角色、道具或场景，并上传参考图，作为后续分镜与画面的视觉基准。
            </p>
            <Button
              type="button"
              variant="primary"
              size="sm"
              icon={<RiAddLine size={14} aria-hidden="true" />}
              onClick={openCreateModal}
            >
              新建
            </Button>
          </div>
        ) : filteredAssets.length === 0 ? (
          <div className="otv-library-empty">
            <p className="otv-library-empty-title">没有符合筛选条件的资产</p>
            <p className="otv-library-empty-desc">尝试切换分类或清空搜索词。</p>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => {
                setTierFilter('all');
                setQuery('');
                setOnlyOutdated(false);
              }}
            >
              重置筛选
            </Button>
          </div>
        ) : (
          <div className="otv-library-grid" data-testid="library-asset-grid">
            {filteredAssets.map((asset) => {
              const primaryImage = asset.refImages[0];
              const outdated = isAssetOutdated(asset);
              const missingImage = asset.refImages.length === 0;
              const statusPill = outdated
                ? { label: '需更新', warning: true }
                : missingImage
                  ? { label: '待补图', warning: false }
                  : null;
              const lookCount = (looksByAssetId.get(asset.id) ?? []).length;
              const selected = asset.id === selectedId;

              return (
                <button
                  key={asset.id}
                  type="button"
                  className={cn('otv-library-card', selected && 'is-selected')}
                  data-testid={`library-card-${asset.id}`}
                  onClick={() => setSelectedId(asset.id)}
                >
                  <div className="otv-library-card-media">
                    {primaryImage ? (
                      <img
                        src={assetFileUrl(projectId, primaryImage.path)}
                        alt={asset.name}
                        loading="lazy"
                      />
                    ) : (
                      <div className="otv-library-placeholder" data-tier={asset.tier}>
                        <span className="otv-library-monogram">{monogramText(asset.name)}</span>
                        {tierIcon(asset.tier, 14)}
                      </div>
                    )}
                    {statusPill && (
                      <span
                        className={cn('otv-library-status-pill', statusPill.warning && 'is-warning')}
                      >
                        {statusPill.label}
                      </span>
                    )}
                  </div>
                  <div className="otv-library-card-body">
                    <div className="otv-library-card-title" title={asset.name}>
                      {asset.name}
                    </div>
                    <div className="otv-library-card-meta">
                      <span>{TIER_LABELS[asset.tier]}</span>
                      {lookCount > 0 && (
                        <span>
                          {asset.tier === 'scene' ? `${lookCount} 个状态` : `${lookCount} 套造型`}
                        </span>
                      )}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {selectedAsset && (
        <aside className="otv-library-drawer" aria-label="资产详情" data-testid="library-detail-drawer">
          <div className="otv-library-drawer-header">
            <div className="otv-library-drawer-title">
              <strong title={selectedAsset.name}>{selectedAsset.name}</strong>
              <span>{TIER_LABELS[selectedAsset.tier]}</span>
            </div>
            <IconButton
              type="button"
              variant="ghost"
              size="sm"
              aria-label="关闭详情"
              icon={<RiCloseLine size={16} aria-hidden="true" />}
              onClick={() => setSelectedId(null)}
            />
          </div>

          <div className="otv-library-drawer-body">
            <div>
              <div className="otv-library-preview-box">
                {drawerPreviewImg ? (
                  <img
                    src={assetFileUrl(projectId, drawerPreviewImg.path)}
                    alt={drawerPreviewImg.label ?? selectedAsset.name}
                  />
                ) : (
                  <div className="otv-library-placeholder" data-tier={selectedAsset.tier}>
                    <span className="otv-library-monogram">{monogramText(selectedAsset.name)}</span>
                    {tierIcon(selectedAsset.tier, 16)}
                  </div>
                )}
              </div>

              {selectedAsset.refImages.length > 1 && (
                <div className="otv-library-thumbs">
                  {selectedAsset.refImages.map((img, idx) => (
                    <button
                      key={img.path}
                      type="button"
                      className={cn('otv-library-thumb-btn', idx === activeImageIdx && 'is-active')}
                      aria-label={img.label ?? `参考图 ${idx + 1}`}
                      onClick={() => setActiveImageIdx(idx)}
                    >
                      <img src={assetFileUrl(projectId, img.path)} alt={img.label ?? selectedAsset.name} />
                    </button>
                  ))}
                </div>
              )}

              <div style={{ marginTop: 'var(--od-space-10)', display: 'flex', alignItems: 'center', gap: 'var(--od-space-8)' }}>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  hidden
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) void handleUploadImage(file);
                  }}
                />
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  loading={uploadingImage}
                  icon={<RiUpload2Line size={14} aria-hidden="true" />}
                  data-testid="library-upload-image-btn"
                  onClick={() => fileInputRef.current?.click()}
                >
                  上传图片
                </Button>
                {selectedAsset.refImages.length > 0 && (
                  <span className="otv-library-hint-row">已上传 {selectedAsset.refImages.length} 张</span>
                )}
              </div>
            </div>

            <div className="otv-library-field">
              <label className="otv-library-label" htmlFor="lib-edit-name">名称</label>
              <input
                id="lib-edit-name"
                className="otv-input"
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
              />
            </div>

            <div className="otv-library-field">
              <label className="otv-library-label" htmlFor="lib-edit-aliases">别名</label>
              <input
                id="lib-edit-aliases"
                className="otv-input"
                placeholder="多个别名用逗号分隔"
                value={draftAliases}
                onChange={(e) => setDraftAliases(e.target.value)}
              />
            </div>

            <div className="otv-library-field">
              <label className="otv-library-label" htmlFor="lib-edit-desc">描述</label>
              <textarea
                id="lib-edit-desc"
                className="otv-library-textarea"
                style={{ minHeight: 68 }}
                value={draftDescription}
                onChange={(e) => setDraftDescription(e.target.value)}
              />
            </div>

            <div className="otv-library-field">
              <label className="otv-library-label" htmlFor="lib-edit-anchor">锚定提示词</label>
              <textarea
                id="lib-edit-anchor"
                className="otv-library-textarea"
                placeholder="固定外貌、材质、光影或特征描述，确保画面稳定一致…"
                value={draftAnchorPrompt}
                onChange={(e) => setDraftAnchorPrompt(e.target.value)}
              />
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <Button
                type="button"
                variant="primary"
                size="sm"
                loading={savingAsset}
                disabled={!draftName.trim()}
                data-testid="library-save-asset-btn"
                onClick={() => void handleSaveAsset()}
              >
                保存修改
              </Button>
            </div>

            <div className="otv-library-section">
              <div className="otv-library-section-head">
                <span className="otv-library-section-title">
                  {selectedAsset.tier === 'scene' ? '场景状态' : '衍生造型'}
                </span>
                <Button
                  type="button"
                  variant="secondary"
                  size="xs"
                  icon={<RiAddLine size={13} aria-hidden="true" />}
                  data-testid="library-add-look-btn"
                  onClick={() => setLookFormOpen((v) => !v)}
                >
                  新增
                </Button>
              </div>

              {lookFormOpen && (
                <form className="otv-library-look-form" onSubmit={(e) => void handleCreateLook(e)}>
                  <input
                    className="otv-input"
                    placeholder={selectedAsset.tier === 'scene' ? '例如：夜晚暴雨、清晨逆光' : '例如：黑色礼服、战损造型'}
                    value={lookName}
                    onChange={(e) => setLookName(e.target.value)}
                    autoFocus
                  />
                  <textarea
                    className="otv-library-textarea"
                    style={{ minHeight: 56 }}
                    placeholder="补充变化细节（可选）"
                    value={lookDescription}
                    onChange={(e) => setLookDescription(e.target.value)}
                  />
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 'var(--od-space-6)' }}>
                    <Button type="button" variant="secondary" size="xs" onClick={() => setLookFormOpen(false)}>
                      取消
                    </Button>
                    <Button type="submit" variant="primary" size="xs" loading={savingLook} disabled={!lookName.trim()}>
                      保存
                    </Button>
                  </div>
                </form>
              )}

              {selectedLooks.length === 0 ? (
                <div className="otv-library-hint-row">
                  {selectedAsset.tier === 'scene'
                    ? '暂无不同时段或天气状态'
                    : '暂无衍生造型'}
                </div>
              ) : (
                <div className="otv-library-look-list">
                  {selectedLooks.map((look) => {
                    const isStale = staleLookIdSet.has(look.id);
                    const busy = busyLookId === look.id;
                    return (
                      <div key={look.id} className="otv-library-look-item" data-testid={`library-look-${look.id}`}>
                        <div className="otv-library-look-head">
                          <div style={{ minWidth: 0 }}>
                            <div className="otv-library-look-name">{look.name}</div>
                            {look.description && (
                              <div className="otv-library-look-desc">{look.description}</div>
                            )}
                          </div>
                          <div className="otv-library-look-badges">
                            {look.isDefault && <span className="otv-badge">默认</span>}
                            {isStale ? (
                              <span className="otv-badge" style={{ color: 'var(--otv-warning)' }}>需更新</span>
                            ) : look.status === 'confirmed' ? (
                              <span className="otv-badge otv-badge-success">已定稿</span>
                            ) : (
                              <span className="otv-badge">草稿</span>
                            )}
                          </div>
                        </div>

                        <div className="otv-library-look-actions">
                          {isStale && (
                            <Button
                              type="button"
                              variant="secondary"
                              size="xs"
                              disabled={busy}
                              data-testid={`library-ack-look-${look.id}`}
                              onClick={() => void handleAcknowledgeLook(look)}
                            >
                              沿用旧图
                            </Button>
                          )}
                          {look.status !== 'confirmed' && (
                            <Button
                              type="button"
                              variant="secondary"
                              size="xs"
                              disabled={busy}
                              icon={<RiCheckLine size={12} aria-hidden="true" />}
                              onClick={() => void handleUpdateLook(look, { status: 'confirmed' })}
                            >
                              定稿
                            </Button>
                          )}
                          {!look.isDefault && (
                            <Button
                              type="button"
                              variant="secondary"
                              size="xs"
                              disabled={busy}
                              onClick={() => void handleUpdateLook(look, { isDefault: true })}
                            >
                              设为默认
                            </Button>
                          )}
                          <IconButton
                            type="button"
                            variant="ghost"
                            size="xs"
                            disabled={busy}
                            aria-label={`删除 ${look.name}`}
                            title="删除"
                            icon={<RiDeleteBinLine size={13} aria-hidden="true" />}
                            onClick={() => void handleDeleteLook(look.id)}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {(() => {
              const directRefs = usage.usageByAssetId[selectedAsset.id] ?? [];
              const lookRefs = selectedLooks.flatMap((l) => usage.usageByLookId[l.id] ?? []);
              const seen = new Set<string>();
              const combined = [...directRefs, ...lookRefs].filter((item) => {
                const k = `${item.canvasId}:${item.nodeId}`;
                if (seen.has(k)) return false;
                seen.add(k);
                return true;
              });
              return (
                <div className="otv-library-section" data-testid="library-canvas-usage">
                  <div className="otv-library-section-head">
                    <span className="otv-library-section-title">
                      画布引用（{combined.length}）
                    </span>
                  </div>
                  {combined.length === 0 ? (
                    <div className="otv-library-hint-row">暂无画布分镜节点引用此资产</div>
                  ) : (
                    <div className="otv-library-look-list">
                      {combined.map((item) => (
                        <div
                          key={`${item.canvasId}:${item.nodeId}`}
                          className="otv-library-look-item"
                          style={{ cursor: 'pointer' }}
                          onClick={() => {
                            navigate(buildWorkspacePath(projectId, 'canvas', item.canvasId));
                            selectNode(item.nodeId);
                          }}
                        >
                          <div className="otv-library-look-head">
                            <div style={{ minWidth: 0 }}>
                              <div className="otv-library-look-name">{item.label}</div>
                              <div className="otv-library-look-desc">
                                {item.canvasName} · {item.nodeType === 'video' ? 'L3 视频' : 'L2 首帧'}
                              </div>
                            </div>
                            <div className="otv-library-look-badges">
                              {item.stale ? (
                                <span className="otv-badge" style={{ color: 'var(--otv-warning)' }}>待处理</span>
                              ) : item.hasOutput ? (
                                <span className="otv-badge otv-badge-success">已生成</span>
                              ) : (
                                <span className="otv-badge">未生成</span>
                              )}
                              <span className="otv-badge">定位</span>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })()}

            <div className="otv-library-danger-zone">
              {confirmDeleteAsset ? (
                <>
                  <span className="otv-library-hint-row">确认删除「{selectedAsset.name}」？</span>
                  <div style={{ display: 'flex', gap: 'var(--od-space-6)' }}>
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      disabled={deletingAsset}
                      onClick={() => setConfirmDeleteAsset(false)}
                    >
                      取消
                    </Button>
                    <Button
                      type="button"
                      variant="danger"
                      size="xs"
                      loading={deletingAsset}
                      onClick={() => void handleDeleteAsset()}
                    >
                      确认删除
                    </Button>
                  </div>
                </>
              ) : (
                <>
                  <span className="otv-library-hint-row">与画布联动待阶段三接入</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    icon={<RiDeleteBinLine size={13} aria-hidden="true" />}
                    onClick={() => setConfirmDeleteAsset(true)}
                  >
                    删除资产
                  </Button>
                </>
              )}
            </div>
          </div>
        </aside>
      )}

      <Dialog.Root open={createOpen} onOpenChange={setCreateOpen}>
        <Dialog.Portal container={portal}>
          <Dialog.Viewport className="otv-modal-backdrop">
            <Dialog.Popup className="otv-modal" style={{ width: 'min(440px, calc(100vw - 32px))' }} data-testid="library-create-modal">
              <div className="otv-modal-header">
                <Dialog.Title className="otv-modal-title">新建资产</Dialog.Title>
                <Dialog.Close
                  render={
                    <IconButton
                      variant="ghost"
                      size="sm"
                      aria-label="关闭"
                      icon={<RiCloseLine size={16} aria-hidden="true" />}
                    />
                  }
                />
              </div>

              <form className="otv-library-modal-body" onSubmit={(e) => void handleCreateAsset(e)}>
                <div className="otv-library-field">
                  <span className="otv-library-label">类型</span>
                  <div className="otv-library-tier-picker">
                    {(['character', 'prop', 'scene'] as const).map((tier) => (
                      <button
                        key={tier}
                        type="button"
                        className={cn('otv-library-tier-btn', newTier === tier && 'is-active')}
                        onClick={() => setNewTier(tier)}
                      >
                        {tierIcon(tier, 14)}
                        <span>{TIER_LABELS[tier]}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="otv-library-field">
                  <label className="otv-library-label" htmlFor="lib-new-name">名称</label>
                  <input
                    id="lib-new-name"
                    className="otv-input"
                    placeholder={
                      newTier === 'character'
                        ? '例如：林晚'
                        : newTier === 'prop'
                          ? '例如：旧怀表'
                          : '例如：雨夜天台'
                    }
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    autoFocus
                    required
                  />
                </div>

                <div className="otv-library-field">
                  <label className="otv-library-label" htmlFor="lib-new-aliases">别名（可选）</label>
                  <input
                    id="lib-new-aliases"
                    className="otv-input"
                    placeholder="多个别名用逗号分隔"
                    value={newAliases}
                    onChange={(e) => setNewAliases(e.target.value)}
                  />
                </div>

                <div className="otv-library-field">
                  <label className="otv-library-label" htmlFor="lib-new-desc">描述</label>
                  <textarea
                    id="lib-new-desc"
                    className="otv-library-textarea"
                    style={{ minHeight: 68 }}
                    placeholder="简要说明定位、气质或使用场景"
                    value={newDescription}
                    onChange={(e) => setNewDescription(e.target.value)}
                  />
                </div>

                <div className="otv-library-field">
                  <label className="otv-library-label" htmlFor="lib-new-anchor">锚定提示词（可选）</label>
                  <textarea
                    id="lib-new-anchor"
                    className="otv-library-textarea"
                    placeholder="固定视觉特征，创建后也可随时补充"
                    value={newAnchorPrompt}
                    onChange={(e) => setNewAnchorPrompt(e.target.value)}
                  />
                </div>

                <div className="otv-library-modal-footer">
                  <Button type="button" variant="secondary" size="sm" onClick={() => setCreateOpen(false)}>
                    取消
                  </Button>
                  <Button
                    type="submit"
                    variant="primary"
                    size="sm"
                    loading={creating}
                    disabled={!newName.trim()}
                    data-testid="library-create-submit-btn"
                  >
                    创建
                  </Button>
                </div>
              </form>
            </Dialog.Popup>
          </Dialog.Viewport>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
