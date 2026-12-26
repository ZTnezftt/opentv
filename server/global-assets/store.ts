import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { writeJsonAtomic } from '../projects/store.ts';
import type {
  AssetCompactMeta,
  CompactGlobalLibraryView,
  GlobalAsset,
  GlobalAssetDerivedIndex,
  GlobalAssetIndex,
  GlobalAssetMissingFile,
  GlobalAssetTier,
  GlobalLook,
  LookCompactMeta,
  LookScope,
  LookStatus,
  ReconcileReport,
} from './types.ts';

const INDEX_FILE = 'index.json';
const DERIVED_INDEX_FILE = 'derived-index.json';
const FILES_DIR = 'files';

function nowIso(): string {
  return new Date().toISOString();
}

function emptyIndex(): GlobalAssetIndex {
  return {
    schemaVersion: 1,
    updatedAt: nowIso(),
    assets: [],
    looks: [],
  };
}

function normalizeText(value: string | undefined): string {
  return (value ?? '').trim().replace(/\s+/g, ' ');
}

export function normalizeLookKey(key: string): string {
  return key
    .split('|')
    .map(part => part.trim())
    .filter(Boolean)
    .join('|');
}

function safeRelativeFilePath(relativePath: string): string {
  const normalized = path.posix.normalize(relativePath.replaceAll('\\', '/')).replace(/^\/+/, '');
  if (!normalized || normalized.startsWith('..') || normalized.includes('/../')) {
    throw new Error(`Invalid global asset file path: ${relativePath}`);
  }
  return normalized;
}

export interface UpsertAssetInput {
  id?: string;
  tier: GlobalAssetTier;
  subKind?: GlobalAsset['subKind'];
  roleLevel?: GlobalAsset['roleLevel'];
  name: string;
  aliases?: string[];
  description?: string;
  anchorPrompt?: string;
  refImages?: GlobalAsset['refImages'];
  source?: GlobalAsset['source'];
  selectImage?: GlobalAsset['refImages'][number];
}

export interface UpsertLookInput {
  id?: string;
  baseId: string;
  role: string;
  name: string;
  description?: string;
  sourceParentVersions?: GlobalLook['parentVersions'];
  components: GlobalLook['components'];
  key: string;
  refImage?: string;
  scope?: LookScope;
  status?: LookStatus;
  isDefault?: boolean;
}

/**
 * Project-scoped shared asset & look library stored at `<projectRoot>/global-assets/`.
 * Shared across all canvases/episodes inside the same project; isolated across projects.
 */
export class GlobalAssetStore {
  readonly rootDir: string;
  readonly indexPath: string;
  readonly derivedIndexPath: string;
  readonly filesDir: string;

  constructor(projectRoot: string) {
    this.rootDir = path.join(projectRoot, 'global-assets');
    this.indexPath = path.join(this.rootDir, INDEX_FILE);
    this.derivedIndexPath = path.join(this.rootDir, DERIVED_INDEX_FILE);
    this.filesDir = path.join(this.rootDir, FILES_DIR);
  }

  private async listFilesRecursive(dir: string = this.filesDir, base: string = ''): Promise<string[]> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
      throw error;
    }
    const out: string[] = [];
    for (const entry of entries) {
      const rel = base ? `${base}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push(...(await this.listFilesRecursive(full, rel)));
      } else if (entry.isFile()) {
        out.push(safeRelativeFilePath(rel));
      }
    }
    return out.sort();
  }

  async ensureLayout(): Promise<void> {
    await mkdir(this.filesDir, { recursive: true });
  }

  private async withFileLock<T>(fn: () => Promise<T>): Promise<T> {
    await this.ensureLayout();
    let lost: Error | undefined;
    const release = await lockfile.lock(this.indexPath, {
      realpath: false,
      stale: 15_000,
      retries: { retries: 90, minTimeout: 20, maxTimeout: 250, randomize: true },
      onCompromised: error => {
        lost = error;
      },
    });
    try {
      const result = await fn();
      if (lost) throw lost;
      return result;
    } finally {
      if (!lost) await release();
    }
  }

  async readIndex(): Promise<GlobalAssetIndex> {
    try {
      const raw = await readFile(this.indexPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<GlobalAssetIndex>;
      return {
        schemaVersion: 1,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : nowIso(),
        assets: Array.isArray(parsed.assets) ? parsed.assets : [],
        looks: Array.isArray(parsed.looks) ? parsed.looks : [],
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return emptyIndex();
      }
      throw error;
    }
  }

  computeDerivedRelations(
    index: GlobalAssetIndex,
    diskState?: { missingFiles: GlobalAssetMissingFile[]; untrackedFiles: string[] },
  ): GlobalAssetDerivedIndex {
    const assetById = new Map<string, GlobalAsset>();
    const looksByBase: Record<string, string[]> = {};
    const looksByOutfit: Record<string, string[]> = {};
    const aliasToAssetIds: Record<string, string[]> = {};
    const staleLookIds: string[] = [];

    const pushUnique = (map: Record<string, string[]>, key: string, id: string) => {
      const normalized = normalizeText(key).toLowerCase();
      if (!normalized) return;
      const list = (map[normalized] ??= []);
      if (!list.includes(id)) list.push(id);
    };

    for (const asset of index.assets) {
      assetById.set(asset.id, asset);
      pushUnique(aliasToAssetIds, asset.name, asset.id);
      for (const alias of asset.aliases ?? []) {
        pushUnique(aliasToAssetIds, alias, asset.id);
      }
    }

    for (const look of index.looks) {
      (looksByBase[look.baseId] ??= []).push(look.id);
      if (look.components.outfit) {
        (looksByOutfit[look.components.outfit] ??= []).push(look.id);
      }

      const base = assetById.get(look.baseId);
      const outfit = look.components.outfit ? assetById.get(look.components.outfit) : undefined;
      const baseStale =
        !base || (look.parentVersions?.base !== undefined && base.version > look.parentVersions.base);
      const outfitStale =
        Boolean(look.components.outfit) &&
        (!outfit || (look.parentVersions?.outfit !== undefined && outfit.version > look.parentVersions.outfit));
      // Only already-generated looks (with refImage) need redraw review when a parent changes.
      // Ungenerated looks automatically pick up the latest parent anchorPrompt/refImages on generation.
      if (look.refImage && (baseStale || outfitStale)) {
        staleLookIds.push(look.id);
      }
    }

    return {
      schemaVersion: 1,
      rebuiltAt: nowIso(),
      looksByBase,
      looksByOutfit,
      aliasToAssetIds,
      staleLookIds,
      missingFiles: diskState?.missingFiles ?? [],
      untrackedFiles: diskState?.untrackedFiles ?? [],
    };
  }

  private async readDerivedIndexRaw(): Promise<GlobalAssetDerivedIndex | undefined> {
    try {
      const raw = await readFile(this.derivedIndexPath, 'utf8');
      return JSON.parse(raw) as GlobalAssetDerivedIndex;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined;
      throw error;
    }
  }

  private async writeIndex(index: GlobalAssetIndex): Promise<void> {
    index.updatedAt = nowIso();
    await writeJsonAtomic(this.indexPath, index);
    // fail-open: a corrupt derived cache can be rebuilt from the authoritative index.
    const prevDerived = await this.readDerivedIndexRaw().catch(() => undefined);
    const derived = this.computeDerivedRelations(index, prevDerived ? {
      missingFiles: prevDerived.missingFiles ?? [],
      untrackedFiles: prevDerived.untrackedFiles ?? [],
    } : undefined);
    await writeJsonAtomic(this.derivedIndexPath, derived);
  }

  async saveFile(relativePath: string, data: Buffer): Promise<string> {
    const safeRel = safeRelativeFilePath(relativePath);
    const absPath = path.join(this.filesDir, safeRel);
    await mkdir(path.dirname(absPath), { recursive: true });
    try {
      await writeFile(absPath, data, { flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (!(await readFile(absPath)).equals(data)) throw new Error('File already exists. Choose a new target: ' + safeRel);
    }
    return safeRel;
  }

  resolveFilePath(relativePath: string): string {
    const safeRel = safeRelativeFilePath(relativePath);
    return path.join(this.filesDir, safeRel);
  }

  async upsertAsset(input: UpsertAssetInput): Promise<GlobalAsset> {
    const name = normalizeText(input.name);
    if (!name) throw new Error('Asset name is required');
    const description = normalizeText(input.description);
    const anchorPrompt = input.anchorPrompt !== undefined ? normalizeText(input.anchorPrompt) : undefined;
    return this.withFileLock(async () => {
      const index = await this.readIndex();
      const existingIdx = input.id
        ? index.assets.findIndex(item => item.id === input.id)
        : -1;
      const now = nowIso();
      if (existingIdx >= 0) {
        const prev = index.assets[existingIdx];
        const image = input.selectImage;
        const next: GlobalAsset = {
          ...prev,
          tier: input.tier,
          subKind: input.tier === 'prop' ? (input.subKind ?? prev.subKind ?? 'other') : undefined,
          roleLevel: input.tier === 'character' ? (input.roleLevel ?? prev.roleLevel ?? 'supporting') : undefined,
          name,
          aliases: input.aliases ? [...new Set(input.aliases.map(normalizeText).filter(Boolean))] : prev.aliases,
          description: input.description === undefined ? prev.description : description,
          anchorPrompt: anchorPrompt !== undefined ? (anchorPrompt || undefined) : prev.anchorPrompt,
          refImages: image ? [image, ...prev.refImages.filter(ref => ref.path !== image.path)] : input.refImages ?? prev.refImages,
          source: input.source ?? prev.source,
        };
        if (isDeepStrictEqual(JSON.parse(JSON.stringify(next)), prev)) return prev;
        const visual = (asset: GlobalAsset) => [asset.name, asset.anchorPrompt || asset.description, asset.refImages[0]?.path];
        if (!isDeepStrictEqual(visual(prev), visual(next))) next.version++;
        next.updatedAt = now;
        index.assets[existingIdx] = next;
        await this.writeIndex(index);
        return next;
      }

      const id = input.id?.trim() || `${input.tier}-${randomUUID().slice(0, 8)}`;
      const created: GlobalAsset = {
        id,
        tier: input.tier,
        subKind: input.tier === 'prop' ? (input.subKind ?? 'other') : undefined,
        roleLevel: input.tier === 'character' ? (input.roleLevel ?? 'supporting') : undefined,
        name,
        aliases: input.aliases ? [...new Set(input.aliases.map(normalizeText).filter(Boolean))] : undefined,
        description,
        ...(anchorPrompt ? { anchorPrompt } : {}),
        refImages: input.selectImage ? [input.selectImage] : input.refImages ?? [],
        source: input.source ?? 'user',
        version: 1,
        updatedAt: now,
      };
      index.assets.push(created);
      await this.writeIndex(index);
      return created;
    });
  }

  async deleteAsset(id: string): Promise<boolean> {
    return this.withFileLock(async () => {
      const index = await this.readIndex();
      const before = index.assets.length;
      index.assets = index.assets.filter(item => item.id !== id);
      if (index.assets.length === before) return false;
      await this.writeIndex(index);
      return true;
    });
  }

  async listAssets(filter?: { tier?: GlobalAssetTier; subKind?: GlobalAsset['subKind'] }): Promise<GlobalAsset[]> {
    const index = await this.readIndex();
    return index.assets.filter(item => {
      if (filter?.tier && item.tier !== filter.tier) return false;
      if (filter?.subKind && item.subKind !== filter.subKind) return false;
      return true;
    });
  }

  async upsertLook(input: UpsertLookInput): Promise<GlobalLook> {
    const normalizedKey = normalizeLookKey(input.key);
    if (!normalizedKey) throw new Error('Look key is required');
    const name = normalizeText(input.name);
    if (!name) throw new Error('Look name is required');
    const role = normalizeText(input.role);
    const description = normalizeText(input.description);

    return this.withFileLock(async () => {
      const index = await this.readIndex();
      const baseAsset = index.assets.find(item => item.id === input.baseId);
      const existingIdx = input.id ? index.looks.findIndex(item => item.id === input.id) : -1;
      const outfitId = input.components.outfit ?? index.looks[existingIdx]?.components.outfit;
      const outfitAsset = outfitId ? index.assets.find(item => item.id === outfitId) : undefined;
      const scope: LookScope = input.scope ?? index.looks[existingIdx]?.scope ?? 'global';

      const now = nowIso();
      if (input.isDefault) {
        for (const item of index.looks) {
          if (item.baseId === input.baseId && item.id !== input.id) {
            item.isDefault = false;
          }
        }
      }

      const parentVersions =
        baseAsset || outfitAsset
          ? {
              ...(baseAsset ? { base: baseAsset.version } : {}),
              ...(outfitAsset ? { outfit: outfitAsset.version } : {}),
            }
          : undefined;

      if (existingIdx >= 0) {
        const prev = index.looks[existingIdx];
        const next: GlobalLook = {
          ...prev,
          baseId: input.baseId,
          role: role || prev.role,
          name,
          description: input.description === undefined ? prev.description : description,
          components: {
            base: input.components.base,
            outfit: (input.components.outfit ?? prev.components.outfit) || undefined,
            makeup: (input.components.makeup ?? prev.components.makeup) || undefined,
          },
          key: normalizedKey,
          refImage: input.refImage ? safeRelativeFilePath(input.refImage) : prev.refImage,
          scope,
          status: input.status ?? prev.status,
          isDefault: input.isDefault ?? prev.isDefault,
        };
        if (next.refImage !== prev.refImage) {
          next.parentVersions = next.sourceParentVersions = input.sourceParentVersions ?? parentVersions;
        }
        if (isDeepStrictEqual(JSON.parse(JSON.stringify(next)), prev)) return prev;
        const visual = (look: GlobalLook) => [look.baseId, look.name, look.description, look.refImage,
          look.components.outfit, look.components.makeup];
        if (!isDeepStrictEqual(visual(prev), visual(next))) next.version++;
        next.updatedAt = now;
        index.looks[existingIdx] = next;
        await this.writeIndex(index);
        return next;
      }

      const id = input.id?.trim() || `look-${randomUUID().slice(0, 8)}`;
      const created: GlobalLook = {
        id,
        baseId: input.baseId,
        role: role || baseAsset?.name || '',
        name,
        description,
        components: { ...input.components },
        key: normalizedKey,
        refImage: input.refImage ? safeRelativeFilePath(input.refImage) : undefined,
        scope,
        status: input.status ?? 'draft',
        isDefault: Boolean(input.isDefault),
        parentVersions: input.sourceParentVersions ?? parentVersions,
        sourceParentVersions: input.refImage ? input.sourceParentVersions ?? parentVersions : undefined,
        version: 1,
        updatedAt: now,
      };
      index.looks.push(created);
      await this.writeIndex(index);
      return created;
    });
  }

  async deleteLook(id: string): Promise<boolean> {
    return this.withFileLock(async () => {
      const index = await this.readIndex();
      const before = index.looks.length;
      index.looks = index.looks.filter(item => item.id !== id);
      if (index.looks.length === before) return false;
      await this.writeIndex(index);
      return true;
    });
  }

  /**
   * Confirm keeping an already-generated look image after a parent asset updated.
   * Syncs `parentVersions` to current parent versions so it leaves `staleLookIds` without changing `refImage`.
   */
  async acknowledgeLookStale(lookId: string): Promise<GlobalLook> {
    return this.withFileLock(async () => {
      const index = await this.readIndex();
      const lookIdx = index.looks.findIndex(item => item.id === lookId);
      if (lookIdx < 0) {
        throw new Error(`Look not found: ${lookId}`);
      }
      const look = index.looks[lookIdx];
      const baseAsset = index.assets.find(item => item.id === look.baseId);
      if (!baseAsset) {
        throw new Error(`Cannot acknowledge look "${lookId}": base asset "${look.baseId}" is missing`);
      }
      const outfitAsset = look.components.outfit
        ? index.assets.find(item => item.id === look.components.outfit)
        : undefined;
      if (look.components.outfit && !outfitAsset) {
        throw new Error(`Cannot acknowledge look "${lookId}": outfit/prop asset "${look.components.outfit}" is missing`);
      }

      const next: GlobalLook = {
        ...look,
        sourceParentVersions: look.sourceParentVersions ?? look.parentVersions,
        parentVersions: {
          base: baseAsset.version,
          ...(outfitAsset ? { outfit: outfitAsset.version } : {}),
        },
        updatedAt: nowIso(),
      };
      index.looks[lookIdx] = next;
      await this.writeIndex(index);
      return next;
    });
  }

  async listLooks(filter?: { baseId?: string; scope?: LookScope; status?: LookStatus }): Promise<GlobalLook[]> {
    const index = await this.readIndex();
    return index.looks.filter(item => {
      if (filter?.baseId && item.baseId !== filter.baseId) return false;
      if (filter?.scope && item.scope !== filter.scope) return false;
      if (filter?.status && item.status !== filter.status) return false;
      return true;
    });
  }

  async getAssetById(id: string): Promise<GlobalAsset | undefined> {
    const index = await this.readIndex();
    return index.assets.find(item => item.id === id);
  }

  async getLookById(id: string): Promise<GlobalLook | undefined> {
    const index = await this.readIndex();
    return index.looks.find(item => item.id === id);
  }

  async getLookByKey(key: string, scope?: LookScope): Promise<GlobalLook | undefined> {
    const normalized = normalizeLookKey(key);
    const index = await this.readIndex();
    const matches = index.looks.filter(item => normalizeLookKey(item.key) === normalized && (!scope || item.scope === scope));
    return matches.length === 1 ? matches[0] : undefined;
  }

  /**
   * Returns a lightweight, path-free metadata snapshot designed for LLM prompts.
   */
  async exportCompactMeta(filter?: { baseIds?: string[]; includeDrafts?: boolean }): Promise<CompactGlobalLibraryView> {
    const index = await this.readIndex();
    const baseFilter = filter?.baseIds?.length ? new Set(filter.baseIds) : null;
    const includeDrafts = filter?.includeDrafts ?? true;

    const toAssetCompact = (asset: GlobalAsset): AssetCompactMeta => ({
      id: asset.id,
      tier: asset.tier,
      ...(asset.subKind ? { subKind: asset.subKind } : {}),
      ...(asset.roleLevel ? { roleLevel: asset.roleLevel } : {}),
      name: asset.name,
      ...(asset.aliases?.length ? { aliases: asset.aliases } : {}),
      description: asset.description,
      ...(asset.anchorPrompt ? { anchorPrompt: asset.anchorPrompt } : {}),
      hasImage: asset.refImages.length > 0,
    });

    const characters = index.assets
      .filter(item => item.tier === 'character' && (!baseFilter || baseFilter.has(item.id)))
      .map(toAssetCompact);
    const props = index.assets
      .filter(item => item.tier === 'prop')
      .map(toAssetCompact);
    const scenes = index.assets
      .filter(item => item.tier === 'scene')
      .map(toAssetCompact);

    const looks: LookCompactMeta[] = index.looks
      .filter(item => {
        if (baseFilter && !baseFilter.has(item.baseId)) return false;
        if (!includeDrafts && item.status !== 'confirmed') return false;
        return true;
      })
      .map(item => ({
        id: item.id,
        role: item.role,
        name: item.name,
        key: item.key,
        description: item.description,
        components: item.components,
        scope: item.scope,
        status: item.status,
        ...(item.isDefault ? { isDefault: true } : {}),
        hasImage: Boolean(item.refImage),
      }));

    return { characters, props, scenes, looks };
  }

  /**
   * Formats the compact library view into a token-efficient plain-text block for cheap LLMs.
   */
  async formatCompactMetaText(filter?: { baseIds?: string[]; includeDrafts?: boolean }): Promise<string> {
    const view = await this.exportCompactMeta(filter);
    const lines: string[] = [];
    for (const tier of ['characters', 'props', 'scenes'] as const) {
      lines.push('## ' + tier);
      for (const item of view[tier]) {
        const names = [item.name, ...(item.aliases ?? [])].join(' / ');
        lines.push([item.id, item.roleLevel, item.hasImage ? '[image]' : '[text]', names,
          item.description, item.anchorPrompt].filter(Boolean).join(' | '));
      }
    }
    lines.push('## looks');
    for (const l of view.looks) {
      const flags = [l.isDefault && 'default', l.status, l.hasImage ? 'image' : 'text'].filter(Boolean).join('/');
      lines.push(`- ${l.id} | key=${l.key} | role=${l.role} | [${flags}] | ${l.description}`);
    }
    return lines.join('\n');
  }

  /**
   * Scans files/ on disk, reconciles missing & untracked files, recomputes
   * reverse/alias/stale indexes, and writes derived-index.json atomically.
   */
  async reconcileAndRebuildIndex(): Promise<ReconcileReport> {
    return this.withFileLock(async () => {
      const index = await this.readIndex();
      const diskFiles = await this.listFilesRecursive();
      const diskSet = new Set(diskFiles);
      const referenced = new Set<string>();
      const missingFiles: GlobalAssetMissingFile[] = [];

      for (const asset of index.assets) {
        for (const ref of asset.refImages) {
          const safe = safeRelativeFilePath(ref.path);
          referenced.add(safe);
          if (!diskSet.has(safe)) {
            missingFiles.push({ ownerType: 'asset', ownerId: asset.id, path: safe });
          }
        }
      }

      for (const look of index.looks) {
        if (look.refImage) {
          const safe = safeRelativeFilePath(look.refImage);
          referenced.add(safe);
          if (!diskSet.has(safe)) {
            missingFiles.push({ ownerType: 'look', ownerId: look.id, path: safe });
          }
        }
      }

      const untrackedFiles = diskFiles.filter(file => !referenced.has(file));
      const derived = this.computeDerivedRelations(index, { missingFiles, untrackedFiles });
      await writeJsonAtomic(this.derivedIndexPath, derived);

      return {
        ok: true,
        derivedIndexPath: this.derivedIndexPath,
        assetCount: index.assets.length,
        lookCount: index.looks.length,
        staleLookCount: derived.staleLookIds.length,
        missingFileCount: missingFiles.length,
        untrackedFileCount: untrackedFiles.length,
        derived,
      };
    });
  }

  async getDerivedIndex(): Promise<GlobalAssetDerivedIndex> {
    const existing = await this.readDerivedIndexRaw();
    if (existing) return existing;
    return this.computeDerivedRelations(await this.readIndex());
  }

  /**
   * Deterministic zero-LLM prefilter: finds candidate asset IDs whose normalized
   * name or alias appears in the shot text.
   */
  async findCandidateAssets(shotText: string): Promise<{
    characterIds: string[];
    sceneIds: string[];
    propIds: string[];
    matchedTerms: string[];
  }> {
    const normalizedShot = normalizeText(shotText).toLowerCase();
    const [index, derived] = await Promise.all([this.readIndex(), this.getDerivedIndex()]);
    const assetById = new Map(index.assets.map(a => [a.id, a]));
    const matchedIds = new Set<string>();
    const matchedTerms: string[] = [];

    for (const [term, ids] of Object.entries(derived.aliasToAssetIds)) {
      if (term && normalizedShot.includes(term)) {
        matchedTerms.push(term);
        for (const id of ids) matchedIds.add(id);
      }
    }

    const characterIds: string[] = [];
    const sceneIds: string[] = [];
    const propIds: string[] = [];

    for (const id of matchedIds) {
      const asset = assetById.get(id);
      if (!asset) continue;
      if (asset.tier === 'character') characterIds.push(id);
      else if (asset.tier === 'scene') sceneIds.push(id);
      else propIds.push(id);
    }

    return { characterIds, sceneIds, propIds, matchedTerms };
  }

  async clearForTest(): Promise<void> {
    await rm(this.rootDir, { recursive: true, force: true });
  }
}
