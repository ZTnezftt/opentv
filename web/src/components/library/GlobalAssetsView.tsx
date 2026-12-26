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

import { useI18n } from '../../store/useI18n';
import { baseEndpoint, uploadLookImage, keepGlobalOutput, type GlobalAsset, type GlobalLook, type GlobalAssetTier as AssetTier } from '../../api/globalAssets';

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

const EMPTY_DERIVED: GlobalAssetDerived = {
  looksByBase: {},
  looksByOutfit: {},
  aliasToAssetIds: {},
  staleLookIds: [],
  missingFiles: [],
  untrackedFiles: [],
  rebuiltAt: '',
};

function assetFileUrl(projectId: string, filePath: string): string {
  return apiUrl(`${baseEndpoint(projectId)}/file?path=${encodeURIComponent(filePath)}`);
}

async function readJson<T>(res: Response): Promise<T> {
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || res.statusText || String(res.status));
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

export function GlobalAssetsView() {
  const { projectId: routeProjectId } = useParams<{ projectId: string }>();
  const navigate = useNavigate();
  const copy = useI18n().globalAssets;
  const TIER_LABELS = copy.tiers;
  const activeProjectId = useAppStore((s) => s.activeProjectId);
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
      outputId?: string;
      hasOutput: boolean;
      stale: boolean;
    }>>;
    usageByLookId: Record<string, Array<{
      canvasId: string;
      canvasName: string;
      nodeId: string;
      label: string;
      nodeType: string;
      outputId?: string;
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
        apiFetch(`${baseEndpoint(projectId)}/usage`),
      ]);
      const data = await readJson<LibrarySnapshot>(res);
      setAssets(Array.isArray(data.assets) ? data.assets : []);
      setLooks(Array.isArray(data.looks) ? data.looks : []);
      setDerived(data.derived ?? EMPTY_DERIVED);
      if (usageRes && usageRes.ok) {
        const usageData = await usageRes.json();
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
      const msg = err instanceof Error ? err.message : copy.loadFailed;
      if (!silent) {
        setLoadError(msg);
      } else {
        pushToast(msg, 'error');
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }, [projectId, pushToast, copy]);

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
  }, [selectedAsset]);

  const handleCheckAssets = async () => {
    if (!projectId || checking) return;
    setChecking(true);
    try {
      const res = await apiFetch(`${baseEndpoint(projectId)}/reconcile`, {
        method: 'POST',
      });
      await readJson(res);
      await fetchLibrary(true);
      pushToast(copy.checked, 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : copy.checkFailed, 'error');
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
      pushToast(copy.created, 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : copy.createFailed, 'error');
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
      pushToast(copy.saved, 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : copy.saveFailed, 'error');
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
        setActiveImageIdx(0);
      } else {
        await fetchLibrary(true);
      }
      if (data.derived) setDerived(data.derived);
      pushToast(copy.uploaded, 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : copy.uploadFailed, 'error');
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
      pushToast(copy.deleted, 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : copy.deleteFailed, 'error');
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
          key: [selectedAsset.name, lookName.trim()].join('|'),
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
      pushToast(selectedAsset.tier === 'scene' ? copy.stateAdded : copy.lookAdded, 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : copy.addFailed, 'error');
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
      pushToast(patch.isDefault ? copy.madeDefault : copy.approved, 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : copy.updateFailed, 'error');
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
      pushToast(copy.keep + " · " + look.name, 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : copy.failed, 'error');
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
      pushToast(copy.removed, 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : copy.deleteFailed, 'error');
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
            <h1 className="otv-library-title">{copy.title}</h1>
            <div className="otv-library-subtitle">
              {copy.intro}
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
              {copy.check}
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              icon={<RiAddLine size={14} aria-hidden="true" />}
              data-testid="library-new-btn"
              onClick={openCreateModal}
            >
              {copy.newItem}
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
            <TabsList aria-label={copy.category}>
              <TabsIndicator />
              {(
                [
                  { id: 'all', label: copy.all, count: counts.all },
                  { id: 'character', label: copy.tiers.character, count: counts.character },
                  { id: 'prop', label: copy.tiers.prop, count: counts.prop },
                  { id: 'scene', label: copy.tiers.scene, count: counts.scene },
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
                <span>{copy.filter}</span>
                <span className="otv-pill-count">{outdatedCount}</span>
              </button>
            )}

            <div className="otv-search-wrap" style={{ width: 'min(220px, 100%)' }}>
              <RiSearchLine size={14} className="otv-subtle" aria-hidden="true" />
              <input
                type="text"
                placeholder={copy.search}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
          </div>
        </div>

        {loading ? (
          <div className="otv-library-empty">
            <div className="otv-library-empty-desc">{copy.loading}</div>
          </div>
        ) : loadError ? (
          <div className="otv-library-empty">
            <div className="otv-library-empty-icon">
              <RiImageLine size={20} aria-hidden="true" />
            </div>
            <p className="otv-library-empty-title">{copy.offline}</p>
            <p className="otv-library-empty-desc">{loadError}</p>
            <Button type="button" variant="secondary" size="sm" onClick={() => void fetchLibrary()}>
              {copy.retry}
            </Button>
          </div>
        ) : assets.length === 0 ? (
          <div className="otv-library-empty" data-testid="library-empty-state">
            <div className="otv-library-empty-icon">
              <RiStackLine size={20} aria-hidden="true" />
            </div>
            <p className="otv-library-empty-title">{copy.empty}</p>
            <p className="otv-library-empty-desc">
              {copy.hint}
            </p>
            <Button
              type="button"
              variant="primary"
              size="sm"
              icon={<RiAddLine size={14} aria-hidden="true" />}
              onClick={openCreateModal}
            >
              {copy.newItem}
            </Button>
          </div>
        ) : filteredAssets.length === 0 ? (
          <div className="otv-library-empty">
            <p className="otv-library-empty-title">{copy.noResults}</p>
            <p className="otv-library-empty-desc">{copy.resetHint}</p>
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
              {copy.reset}
            </Button>
          </div>
        ) : (
          <div className="otv-library-grid" data-testid="library-asset-grid">
            {filteredAssets.map((asset) => {
              const primaryImage = asset.refImages[0];
              const outdated = isAssetOutdated(asset);
              const missingImage = asset.refImages.length === 0;
              const statusPill = outdated
                ? { label: copy.review, warning: true }
                : missingImage
                  ? { label: copy.textOnly, warning: false }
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
                          {asset.tier === 'scene' ? lookCount + " " + copy.states : lookCount + " " + copy.looks}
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
        <aside className="otv-library-drawer" aria-label={copy.details} data-testid="library-detail-drawer">
          <div className="otv-library-drawer-header">
            <div className="otv-library-drawer-title">
              <strong title={selectedAsset.name}>{selectedAsset.name}</strong>
              <span>{TIER_LABELS[selectedAsset.tier]}</span>
            </div>
            <IconButton
              type="button"
              variant="ghost"
              size="sm"
              aria-label={copy.closeDetails}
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
                      aria-label={img.label ?? copy.reference + " " + (idx + 1)}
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
                  {copy.uploadImage}
                </Button>
                {selectedAsset.refImages.length > 0 && (
                  <span className="otv-library-hint-row">{copy.uploaded} · {selectedAsset.refImages.length}</span>
                )}
              </div>
            </div>

            <div className="otv-library-field">
              <label className="otv-library-label" htmlFor="lib-edit-name">{copy.name}</label>
              <input
                id="lib-edit-name"
                className="otv-input"
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
              />
            </div>

            <div className="otv-library-field">
              <label className="otv-library-label" htmlFor="lib-edit-aliases">{copy.aliases}</label>
              <input
                id="lib-edit-aliases"
                className="otv-input"
                placeholder={copy.aliasHint}
                value={draftAliases}
                onChange={(e) => setDraftAliases(e.target.value)}
              />
            </div>

            <div className="otv-library-field">
              <label className="otv-library-label" htmlFor="lib-edit-desc">{copy.description}</label>
              <textarea
                id="lib-edit-desc"
                className="otv-library-textarea"
                style={{ minHeight: 68 }}
                value={draftDescription}
                onChange={(e) => setDraftDescription(e.target.value)}
              />
            </div>

            <div className="otv-library-field">
              <label className="otv-library-label" htmlFor="lib-edit-anchor">{copy.anchor}</label>
              <textarea
                id="lib-edit-anchor"
                className="otv-library-textarea"
                placeholder={copy.anchorHint}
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
                {copy.saveChanges}
              </Button>
            </div>

            <div className="otv-library-section">
              <div className="otv-library-section-head">
                <span className="otv-library-section-title">
                  {selectedAsset.tier === 'scene' ? copy.sceneStates : copy.derived}
                </span>
                <Button
                  type="button"
                  variant="secondary"
                  size="xs"
                  icon={<RiAddLine size={13} aria-hidden="true" />}
                  data-testid="library-add-look-btn"
                  onClick={() => setLookFormOpen((v) => !v)}
                >
                  {copy.add}
                </Button>
              </div>

              {lookFormOpen && (
                <form className="otv-library-look-form" onSubmit={(e) => void handleCreateLook(e)}>
                  <input
                    className="otv-input"
                    placeholder={selectedAsset.tier === 'scene' ? copy.sceneExample : copy.lookExample}
                    value={lookName}
                    onChange={(e) => setLookName(e.target.value)}
                    autoFocus
                  />
                  <textarea
                    className="otv-library-textarea"
                    style={{ minHeight: 56 }}
                    placeholder={copy.extra}
                    value={lookDescription}
                    onChange={(e) => setLookDescription(e.target.value)}
                  />
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 'var(--od-space-6)' }}>
                    <Button type="button" variant="secondary" size="xs" onClick={() => setLookFormOpen(false)}>
                      {copy.cancel}
                    </Button>
                    <Button type="submit" variant="primary" size="xs" loading={savingLook} disabled={!lookName.trim()}>
                      {copy.save}
                    </Button>
                  </div>
                </form>
              )}

              {selectedLooks.length === 0 ? (
                <div className="otv-library-hint-row">
                  {selectedAsset.tier === 'scene'
                    ? copy.noStates
                    : copy.noLooks}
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
                            {look.isDefault && <span className="otv-badge">{copy.defaultLabel}</span>}
                            {isStale ? (
                              <span className="otv-badge" style={{ color: 'var(--otv-warning)' }}>{copy.review}</span>
                            ) : look.status === 'confirmed' ? (
                              <span className="otv-badge otv-badge-success">{copy.approved}</span>
                            ) : (
                              <span className="otv-badge">{copy.draft}</span>
                            )}
                          </div>
                        </div>

                        {look.refImage && <img width={72} alt={look.name} src={assetFileUrl(projectId, look.refImage)} />}
                        <div className="otv-library-look-actions">
                          <label>{copy.upload}
                            <input type="file" accept="image/*" disabled={busy} onChange={async e => {
                              const file = e.target.files?.[0];
                              if (!file) return;
                              e.target.value = '';
                              setBusyLookId(look.id);
                              try {
                                await uploadLookImage(projectId, look.id, file);
                                await fetchLibrary(true);
                              } catch (error) {
                                pushToast(String(error), 'error');
                              } finally { setBusyLookId(null); }
                            }} />
                          </label>
                          {isStale && (
                            <Button
                              type="button"
                              variant="secondary"
                              size="xs"
                              disabled={busy}
                              data-testid={`library-ack-look-${look.id}`}
                              onClick={() => void handleAcknowledgeLook(look)}
                            >
                              {copy.reuse}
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
                              {copy.confirm}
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
                              {copy.setDefault}
                            </Button>
                          )}
                          <IconButton
                            type="button"
                            variant="ghost"
                            size="xs"
                            disabled={busy}
                            aria-label={copy.remove + " " + look.name}
                            title={copy.remove}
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
                      {copy.usage} ({combined.length})
                    </span>
                  </div>
                  {combined.length === 0 ? (
                    <div className="otv-library-hint-row">{copy.noUsage}</div>
                  ) : (
                    <div className="otv-library-look-list">
                      {combined.map((item) => (
                        <div
                          key={`${item.canvasId}:${item.nodeId}`}
                          className="otv-library-look-item"
                          style={{ cursor: 'pointer' }}
                          onClick={() => {
                            navigate(buildWorkspacePath(projectId, 'canvas', item.canvasId), {
                              state: { assetFocus: { projectId, canvasId: item.canvasId, nodeId: item.nodeId } },
                            });
                          }}
                        >
                          <div className="otv-library-look-head">
                            <div style={{ minWidth: 0 }}>
                              <div className="otv-library-look-name">{item.label}</div>
                              <div className="otv-library-look-desc">
                                {item.canvasName} · {item.nodeType === 'video' ? copy.video : copy.frame}
                              </div>
                            </div>
                            <div className="otv-library-look-badges">
                              {item.stale ? (
                                <span className="otv-badge" style={{ color: 'var(--otv-warning)' }}>{copy.pending}</span>
                              ) : item.hasOutput ? (
                                <span className="otv-badge otv-badge-success">{copy.done}</span>
                              ) : (
                                <span className="otv-badge">{copy.todo}</span>
                              )}
                              {item.stale && item.outputId && (
                                <Button size="xs" variant="secondary" onClick={async e => {
                                  e.stopPropagation();
                                  try {
                                    await keepGlobalOutput(projectId, item.canvasId, item.nodeId, item.outputId!);
                                    await fetchLibrary(true);
                                  } catch (error) { pushToast(String(error), 'error'); }
                                }}>{copy.keep}</Button>
                              )}
                              <span className="otv-badge">{copy.locate}</span>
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
                  <span className="otv-library-hint-row">{copy.remove} · {selectedAsset.name}?</span>
                  <div style={{ display: 'flex', gap: 'var(--od-space-6)' }}>
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      disabled={deletingAsset}
                      onClick={() => setConfirmDeleteAsset(false)}
                    >
                      {copy.cancel}
                    </Button>
                    <Button
                      type="button"
                      variant="danger"
                      size="xs"
                      loading={deletingAsset}
                      onClick={() => void handleDeleteAsset()}
                    >
                      {copy.confirmDelete}
                    </Button>
                  </div>
                </>
              ) : (
                <>
                  <span className="otv-library-hint-row">{copy.deleteHint}</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    icon={<RiDeleteBinLine size={13} aria-hidden="true" />}
                    onClick={() => setConfirmDeleteAsset(true)}
                  >
                    {copy.deleteAsset}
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
                <Dialog.Title className="otv-modal-title">{copy.newAsset}</Dialog.Title>
                <Dialog.Close
                  render={
                    <IconButton
                      variant="ghost"
                      size="sm"
                      aria-label={copy.close}
                      icon={<RiCloseLine size={16} aria-hidden="true" />}
                    />
                  }
                />
              </div>

              <form className="otv-library-modal-body" onSubmit={(e) => void handleCreateAsset(e)}>
                <div className="otv-library-field">
                  <span className="otv-library-label">{copy.type}</span>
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
                  <label className="otv-library-label" htmlFor="lib-new-name">{copy.name}</label>
                  <input
                    id="lib-new-name"
                    className="otv-input"
                    placeholder={
                      newTier === 'character'
                        ? copy.personExample
                        : newTier === 'prop'
                          ? copy.propExample
                          : copy.locationExample
                    }
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    autoFocus
                    required
                  />
                </div>

                <div className="otv-library-field">
                  <label className="otv-library-label" htmlFor="lib-new-aliases">{copy.optionalAliases}</label>
                  <input
                    id="lib-new-aliases"
                    className="otv-input"
                    placeholder={copy.aliasHint}
                    value={newAliases}
                    onChange={(e) => setNewAliases(e.target.value)}
                  />
                </div>

                <div className="otv-library-field">
                  <label className="otv-library-label" htmlFor="lib-new-desc">{copy.description}</label>
                  <textarea
                    id="lib-new-desc"
                    className="otv-library-textarea"
                    style={{ minHeight: 68 }}
                    placeholder={copy.descriptionHint}
                    value={newDescription}
                    onChange={(e) => setNewDescription(e.target.value)}
                  />
                </div>

                <div className="otv-library-field">
                  <label className="otv-library-label" htmlFor="lib-new-anchor">{copy.optionalAnchor}</label>
                  <textarea
                    id="lib-new-anchor"
                    className="otv-library-textarea"
                    placeholder={copy.optionalAnchorHint}
                    value={newAnchorPrompt}
                    onChange={(e) => setNewAnchorPrompt(e.target.value)}
                  />
                </div>

                <div className="otv-library-modal-footer">
                  <Button type="button" variant="secondary" size="sm" onClick={() => setCreateOpen(false)}>
                    {copy.cancel}
                  </Button>
                  <Button
                    type="submit"
                    variant="primary"
                    size="sm"
                    loading={creating}
                    disabled={!newName.trim()}
                    data-testid="library-create-submit-btn"
                  >
                    {copy.create}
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
