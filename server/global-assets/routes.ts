import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Context, Hono } from 'hono';
import { isCanonicalProjectId, type ProjectStore } from '../projects/store.ts';
import { mediaType } from '../request-guard.ts';
import { GlobalAssetStore } from './store.ts';
import type {
  CharacterRoleLevel,
  GlobalAssetDerivedIndex,
  GlobalAssetTier,
  GlobalLookComponents,
  LookScope,
  LookStatus,
  PropSubKind,
} from './types.ts';

export interface GlobalAssetsRouteDeps {
  store: ProjectStore;
  canAccessProject?: (c: Context, projectId: string) => boolean;
}

const VALID_TIERS = new Set<GlobalAssetTier>(['scene', 'prop', 'character']);
const VALID_SUB_KINDS = new Set<PropSubKind>(['uniform', 'weapon', 'accessory', 'other']);
const VALID_ROLE_LEVELS = new Set<CharacterRoleLevel>(['lead', 'supporting']);
const VALID_LOOK_SCOPES = new Set<LookScope>(['global', 'episode']);
const VALID_LOOK_STATUSES = new Set<LookStatus>(['draft', 'confirmed']);

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const EXT_BY_IMAGE_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

function emptyDerivedIndex(): GlobalAssetDerivedIndex {
  return {
    schemaVersion: 1,
    rebuiltAt: new Date(0).toISOString(),
    looksByBase: {},
    looksByOutfit: {},
    aliasToAssetIds: {},
    staleLookIds: [],
    missingFiles: [],
    untrackedFiles: [],
  };
}

function isNotFoundError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'ENOENT') return true;
  if (error instanceof Error && /project not found/i.test(error.message)) return true;
  return false;
}

function imageContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return IMAGE_MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

function sanitizeImageFilename(rawName: string | undefined, mimeType: string | undefined, assetId: string): string {
  const fallbackExt = (mimeType && EXT_BY_IMAGE_MIME[mimeType.toLowerCase()]) || '.png';
  const base = rawName ? path.basename(rawName.replaceAll('\\', '/')) : '';
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^_+/, '');
  const safeAssetId = assetId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'asset';
  const ext = path.extname(cleaned).toLowerCase();
  const finalExt = IMAGE_MIME_BY_EXT[ext] ? ext : fallbackExt;
  const stem = (cleaned ? cleaned.slice(0, cleaned.length - ext.length) : 'ref')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 48) || 'ref';
  return `${safeAssetId}-${randomUUID().slice(0, 8)}-${stem}${finalExt}`;
}

function decodeBase64Image(raw: string): Buffer {
  const trimmed = raw.trim();
  const commaIdx = trimmed.startsWith('data:') ? trimmed.indexOf(',') : -1;
  const payload = commaIdx >= 0 ? trimmed.slice(commaIdx + 1) : trimmed;
  return Buffer.from(payload, 'base64');
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function registerGlobalAssetsRoutes(app: Hono, deps: GlobalAssetsRouteDeps): void {
  const resolveStore = async (
    c: Context,
  ): Promise<{ projectId: string; gaStore: GlobalAssetStore } | null> => {
    const projectId = c.req.param('id') ?? '';
    const allowed = deps.canAccessProject
      ? deps.canAccessProject(c, projectId)
      : isCanonicalProjectId(projectId);
    if (!allowed) return null;

    try {
      const project = await deps.store.getProject(projectId);
      if (!project.rootDir) return null;
      return { projectId: project.id, gaStore: new GlobalAssetStore(project.rootDir) };
    } catch (error) {
      if (isNotFoundError(error)) return null;
      throw error;
    }
  };

  const syncCanvasStaleFlags = async (projectId: string, gaStore: GlobalAssetStore) => {
    try {
      const index = await gaStore.readIndex();
      const assetVer = new Map(index.assets.map(a => [a.id, a.version]));
      const lookVer = new Map(index.looks.map(l => [l.id, l.version]));
      const canvases = await deps.store.listCanvases(projectId).catch(() => []);
      for (const meta of canvases) {
        const canvas = await deps.store.getCanvas(projectId, meta.id).catch(() => undefined);
        if (!canvas) continue;
        let changed = false;
        const nextNodes = canvas.nodes.map(node => {
          if (node.type !== 'image' || !node.data.outputAssets?.length) return node;
          const snap = node.data.globalAssetSnapshot as
            | { assetVersions?: Record<string, number>; lookVersions?: Record<string, number> }
            | undefined;
          if (!snap) return node;
          const lookOutdated = Object.entries(snap.lookVersions ?? {}).some(([id, v]) => {
            const cur = lookVer.get(id);
            return cur === undefined || cur > v;
          });
          const assetOutdated = Object.entries(snap.assetVersions ?? {}).some(([id, v]) => {
            const cur = assetVer.get(id);
            return cur === undefined || cur > v;
          });
          if (lookOutdated || assetOutdated) {
            if (node.data.stale !== true || node.data.staleReason !== '上游全局资产已更新') {
              changed = true;
              return {
                ...node,
                data: { ...node.data, stale: true, staleReason: '上游全局资产已更新' },
              };
            }
          }
          return node;
        });
        if (changed) {
          await deps.store.updateCanvas(projectId, canvas.id, { nodes: nextNodes });
        }
      }
    } catch {
      // Never fail asset/look writes due to optional canvas badge sync.
    }
  };

  // GET /api/projects/:id/global-assets
  app.get('/projects/:id/global-assets', async (c) => {
    const resolved = await resolveStore(c);
    if (!resolved) return c.notFound();
    const { projectId, gaStore } = resolved;

    if (!existsSync(gaStore.indexPath)) {
      return c.json({
        ok: true,
        projectId,
        assets: [],
        looks: [],
        derived: emptyDerivedIndex(),
      });
    }

    const [index, derived] = await Promise.all([
      gaStore.readIndex(),
      gaStore.getDerivedIndex(),
    ]);

    return c.json({
      ok: true,
      projectId,
      assets: index.assets,
      looks: index.looks,
      derived,
    });
  });

  // GET /api/projects/:id/global-assets/usage
  app.get('/projects/:id/global-assets/usage', async (c) => {
    const resolved = await resolveStore(c);
    if (!resolved) return c.notFound();
    const { projectId, gaStore } = resolved;

    const usageByAssetId: Record<string, Array<{
      canvasId: string;
      canvasName: string;
      nodeId: string;
      label: string;
      nodeType: string;
      hasOutput: boolean;
      stale: boolean;
    }>> = {};
    const usageByLookId: typeof usageByAssetId = {};

    const pushUnique = (
      map: typeof usageByAssetId,
      key: string,
      entry: {
        canvasId: string;
        canvasName: string;
        nodeId: string;
        label: string;
        nodeType: string;
        hasOutput: boolean;
        stale: boolean;
      },
    ) => {
      const list = (map[key] ??= []);
      if (!list.some(item => item.canvasId === entry.canvasId && item.nodeId === entry.nodeId)) {
        list.push(entry);
      }
    };

    if (!existsSync(gaStore.indexPath)) {
      return c.json({ ok: true, projectId, usageByAssetId, usageByLookId, staleNodeCount: 0 });
    }

    const index = await gaStore.readIndex();
    const assetVersionById = new Map(index.assets.map(a => [a.id, a.version]));
    const lookVersionById = new Map(index.looks.map(l => [l.id, l.version]));
    const canvases = await deps.store.listCanvases(projectId).catch(() => []);
    const staleNodeKeys = new Set<string>();

    for (const meta of canvases) {
      const canvas = await deps.store.getCanvas(projectId, meta.id).catch(() => undefined);
      if (!canvas) continue;
      const nodesById = new Map(canvas.nodes.map(n => [n.id, n]));

      for (const node of canvas.nodes) {
        const slots = (node.data.globalAssetSlots ?? []) as Array<{ assetId?: string; lookId?: string }>;
        const snap = node.data.globalAssetSnapshot as
          | { assetVersions?: Record<string, number>; lookVersions?: Record<string, number>; keyframeTakeId?: string }
          | undefined;
        const hasOutput = Boolean(node.data.outputAssets?.length);

        let isNodeStale = false;
        if (hasOutput && node.type === 'image' && snap) {
          for (const [id, ver] of Object.entries(snap.lookVersions ?? {})) {
            const cur = lookVersionById.get(id);
            if (cur === undefined || cur > ver) isNodeStale = true;
          }
          for (const [id, ver] of Object.entries(snap.assetVersions ?? {})) {
            const cur = assetVersionById.get(id);
            if (cur === undefined || cur > ver) isNodeStale = true;
          }
        }
        if (hasOutput && node.type === 'video' && typeof node.data.sourceKeyframeTakeId === 'string') {
          const incoming = canvas.edges.filter(e => e.target === node.id);
          const preferred =
            incoming.find(e => e.targetHandle === 'first_frame') ??
            incoming.find(e => {
              const src = nodesById.get(e.source);
              return src?.type === 'image' && e.targetHandle !== 'end_frame' && e.targetHandle !== 'last_frame';
            });
          const srcNode = preferred ? nodesById.get(preferred.source) : undefined;
          const currentTake =
            (srcNode?.data.globalAssetSnapshot as { keyframeTakeId?: string } | undefined)?.keyframeTakeId ??
            srcNode?.data.outputAssets?.[0]?.id;
          if (currentTake && currentTake !== node.data.sourceKeyframeTakeId) {
            isNodeStale = true;
          }
        }

        if (isNodeStale) staleNodeKeys.add(`${canvas.id}:${node.id}`);

        const entry = {
          canvasId: canvas.id,
          canvasName: canvas.name || meta.name || canvas.id,
          nodeId: node.id,
          label: String(node.data.label || node.id),
          nodeType: node.type,
          hasOutput,
          stale: isNodeStale,
        };

        for (const slot of slots) {
          if (slot.assetId) pushUnique(usageByAssetId, slot.assetId, entry);
          if (slot.lookId) pushUnique(usageByLookId, slot.lookId, entry);
        }
        for (const assetId of Object.keys(snap?.assetVersions ?? {})) {
          pushUnique(usageByAssetId, assetId, entry);
        }
        for (const lookId of Object.keys(snap?.lookVersions ?? {})) {
          pushUnique(usageByLookId, lookId, entry);
        }
      }
    }

    return c.json({
      ok: true,
      projectId,
      usageByAssetId,
      usageByLookId,
      staleNodeCount: staleNodeKeys.size,
    });
  });

  // POST /api/projects/:id/global-assets/assets
  app.post('/projects/:id/global-assets/assets', async (c) => {
    const resolved = await resolveStore(c);
    if (!resolved) return c.notFound();
    const { projectId, gaStore } = resolved;

    let body: {
      id?: string;
      tier?: string;
      subKind?: string;
      roleLevel?: string;
      name?: string;
      aliases?: string[];
      description?: string;
      anchorPrompt?: string;
    };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    if (!body || typeof body !== 'object') {
      return c.json({ error: 'Request body must be a JSON object' }, 400);
    }
    if (!body.tier || !VALID_TIERS.has(body.tier as GlobalAssetTier)) {
      return c.json({ error: 'Invalid or missing asset tier (expected scene, prop, or character)' }, 400);
    }
    if (!isNonEmptyString(body.name)) {
      return c.json({ error: 'Asset name is required' }, 400);
    }

    const subKind =
      typeof body.subKind === 'string' && VALID_SUB_KINDS.has(body.subKind as PropSubKind)
        ? (body.subKind as PropSubKind)
        : undefined;
    const roleLevel =
      typeof body.roleLevel === 'string' && VALID_ROLE_LEVELS.has(body.roleLevel as CharacterRoleLevel)
        ? (body.roleLevel as CharacterRoleLevel)
        : undefined;

    try {
      const asset = await gaStore.upsertAsset({
        id: typeof body.id === 'string' ? body.id : undefined,
        tier: body.tier as GlobalAssetTier,
        subKind,
        roleLevel,
        name: body.name,
        aliases: Array.isArray(body.aliases)
          ? body.aliases.filter((a): a is string => typeof a === 'string')
          : undefined,
        description: typeof body.description === 'string' ? body.description : '',
        anchorPrompt: typeof body.anchorPrompt === 'string' ? body.anchorPrompt : undefined,
      });
      const derived = await gaStore.getDerivedIndex();
      await syncCanvasStaleFlags(projectId, gaStore);
      return c.json({ ok: true, projectId, asset, derived });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Failed to save asset' }, 400);
    }
  });

  // DELETE /api/projects/:id/global-assets/assets/:assetId
  app.delete('/projects/:id/global-assets/assets/:assetId', async (c) => {
    const resolved = await resolveStore(c);
    if (!resolved) return c.notFound();
    const { gaStore } = resolved;
    const assetId = c.req.param('assetId');

    if (!existsSync(gaStore.indexPath)) {
      return c.json({ ok: true, deleted: false, derived: emptyDerivedIndex() });
    }

    const deleted = await gaStore.deleteAsset(assetId);
    const derived = await gaStore.getDerivedIndex();
    return c.json({ ok: true, deleted, derived });
  });

  // POST /api/projects/:id/global-assets/assets/:assetId/image
  app.post('/projects/:id/global-assets/assets/:assetId/image', async (c) => {
    const resolved = await resolveStore(c);
    if (!resolved) return c.notFound();
    const { gaStore } = resolved;
    const assetId = c.req.param('assetId');

    const existing = await gaStore.getAssetById(assetId);
    if (!existing) {
      return c.json({ error: `Asset not found: ${assetId}` }, 404);
    }

    let buffer: Buffer;
    let filename: string | undefined;
    let mimeType: string | undefined;
    let label: string | undefined;

    const reqMediaType = mediaType(c.req.raw);
    if (reqMediaType === 'multipart/form-data') {
      const form = await c.req.formData();
      const fileEntry = form.get('file');
      if (!fileEntry || typeof fileEntry === 'string') {
        return c.json({ error: 'Missing file in multipart form data' }, 400);
      }
      filename = fileEntry.name || undefined;
      mimeType = fileEntry.type || undefined;
      buffer = Buffer.from(await fileEntry.arrayBuffer());
      const rawLabel = form.get('label');
      if (typeof rawLabel === 'string' && rawLabel.trim()) {
        label = rawLabel.trim();
      }
    } else if (reqMediaType === 'application/json') {
      let body: { filename?: string; base64?: string; mimeType?: string; label?: string };
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid JSON body' }, 400);
      }
      if (!isNonEmptyString(body?.base64)) {
        return c.json({ error: 'Missing base64 image data' }, 400);
      }
      filename = typeof body.filename === 'string' ? body.filename : undefined;
      mimeType = typeof body.mimeType === 'string' ? body.mimeType : undefined;
      buffer = decodeBase64Image(body.base64);
      if (typeof body.label === 'string' && body.label.trim()) {
        label = body.label.trim();
      }
    } else {
      return c.json({ error: 'Expected multipart/form-data or application/json' }, 400);
    }

    if (buffer.length === 0) {
      return c.json({ error: 'Image file is empty' }, 400);
    }

    const relFilename = sanitizeImageFilename(filename, mimeType, existing.id);
    const savedPath = await gaStore.saveFile(relFilename, buffer);

    const nextRefImages = [
      ...existing.refImages,
      { path: savedPath, ...(label ? { label } : {}) },
    ];

    const asset = await gaStore.upsertAsset({
      id: existing.id,
      tier: existing.tier,
      subKind: existing.subKind,
      roleLevel: existing.roleLevel,
      name: existing.name,
      aliases: existing.aliases,
      description: existing.description,
      anchorPrompt: existing.anchorPrompt,
      refImages: nextRefImages,
      source: existing.source,
    });
    const derived = await gaStore.getDerivedIndex();

    return c.json({ ok: true, asset, savedPath, derived });
  });

  // GET /api/projects/:id/global-assets/file?path=<relativePath>
  app.get('/projects/:id/global-assets/file', async (c) => {
    const resolved = await resolveStore(c);
    if (!resolved) return c.notFound();
    const { gaStore } = resolved;

    const relPath = c.req.query('path');
    if (!isNonEmptyString(relPath)) {
      return c.json({ error: 'Missing path query parameter' }, 400);
    }

    let absPath: string;
    try {
      absPath = gaStore.resolveFilePath(relPath);
    } catch {
      return c.json({ error: 'Invalid file path' }, 400);
    }

    const filesRoot = path.resolve(gaStore.filesDir);
    const resolvedAbs = path.resolve(absPath);
    if (!resolvedAbs.startsWith(`${filesRoot}${path.sep}`)) {
      return c.json({ error: 'Invalid file path' }, 400);
    }

    try {
      const data = await readFile(resolvedAbs);
      return new Response(new Uint8Array(data), {
        status: 200,
        headers: {
          'Content-Type': imageContentType(resolvedAbs),
          'Cache-Control': 'private, max-age=300',
        },
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return c.json({ error: 'File not found' }, 404);
      }
      throw error;
    }
  });

  // POST /api/projects/:id/global-assets/looks
  app.post('/projects/:id/global-assets/looks', async (c) => {
    const resolved = await resolveStore(c);
    if (!resolved) return c.notFound();
    const { projectId, gaStore } = resolved;

    let body: {
      id?: string;
      baseId?: string;
      role?: string;
      name?: string;
      description?: string;
      key?: string;
      components?: GlobalLookComponents;
      scope?: string;
      status?: string;
      isDefault?: boolean;
    };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    if (!body || typeof body !== 'object') {
      return c.json({ error: 'Request body must be a JSON object' }, 400);
    }
    if (!isNonEmptyString(body.baseId)) {
      return c.json({ error: 'Look baseId is required' }, 400);
    }
    if (!isNonEmptyString(body.name)) {
      return c.json({ error: 'Look name is required' }, 400);
    }
    if (!isNonEmptyString(body.key)) {
      return c.json({ error: 'Look key is required' }, 400);
    }
    if (!body.components || typeof body.components !== 'object' || !isNonEmptyString(body.components.base)) {
      return c.json({ error: 'Look components.base is required' }, 400);
    }

    const scope =
      typeof body.scope === 'string' && VALID_LOOK_SCOPES.has(body.scope as LookScope)
        ? (body.scope as LookScope)
        : undefined;
    const status =
      typeof body.status === 'string' && VALID_LOOK_STATUSES.has(body.status as LookStatus)
        ? (body.status as LookStatus)
        : undefined;

    try {
      const look = await gaStore.upsertLook({
        id: typeof body.id === 'string' ? body.id : undefined,
        baseId: body.baseId,
        role: typeof body.role === 'string' ? body.role : '',
        name: body.name,
        description: typeof body.description === 'string' ? body.description : '',
        key: body.key,
        components: {
          base: body.components.base,
          ...(typeof body.components.outfit === 'string' ? { outfit: body.components.outfit } : {}),
          ...(typeof body.components.makeup === 'string' ? { makeup: body.components.makeup } : {}),
        },
        scope,
        status,
        isDefault: typeof body.isDefault === 'boolean' ? body.isDefault : undefined,
      });
      const derived = await gaStore.getDerivedIndex();
      await syncCanvasStaleFlags(projectId, gaStore);
      return c.json({ ok: true, projectId, look, derived });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Failed to save look' }, 400);
    }
  });

  // DELETE /api/projects/:id/global-assets/looks/:lookId
  app.delete('/projects/:id/global-assets/looks/:lookId', async (c) => {
    const resolved = await resolveStore(c);
    if (!resolved) return c.notFound();
    const { gaStore } = resolved;
    const lookId = c.req.param('lookId');

    if (!existsSync(gaStore.indexPath)) {
      return c.json({ ok: true, deleted: false, derived: emptyDerivedIndex() });
    }

    const deleted = await gaStore.deleteLook(lookId);
    const derived = await gaStore.getDerivedIndex();
    return c.json({ ok: true, deleted, derived });
  });

  // POST /api/projects/:id/global-assets/looks/:lookId/acknowledge
  app.post('/projects/:id/global-assets/looks/:lookId/acknowledge', async (c) => {
    const resolved = await resolveStore(c);
    if (!resolved) return c.notFound();
    const { projectId, gaStore } = resolved;
    const lookId = c.req.param('lookId');

    try {
      const look = await gaStore.acknowledgeLookStale(lookId);
      const derived = await gaStore.getDerivedIndex();
      return c.json({ ok: true, projectId, look, derived });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to acknowledge look';
      const status = /not found/i.test(message) ? 404 : 400;
      return c.json({ error: message }, status);
    }
  });

  // POST /api/projects/:id/global-assets/reconcile
  app.post('/projects/:id/global-assets/reconcile', async (c) => {
    const resolved = await resolveStore(c);
    if (!resolved) return c.notFound();
    const { projectId, gaStore } = resolved;

    const report = await gaStore.reconcileAndRebuildIndex();
    return c.json({ ...report, ok: true, projectId });
  });
}
