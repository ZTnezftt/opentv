import { missingIndexMessage, missingLibrary } from '../global-assets/mode.ts';
import { syncCanvasStaleFlags } from '../global-assets/review.ts';
import { readFile } from 'node:fs/promises';
import * as z from 'zod';
import {
  buildKeyframeAssemblyPlan,
  DEFAULT_MAX_REF_IMAGES,
  resolveAgentDecision,
  type KeyframeSlotInput,
  type LookMatchDecision,
} from '../global-assets/agent.ts';
import { GlobalAssetStore, normalizeLookKey } from '../global-assets/store.ts';
import type { McpDeps, McpToolCategory, McpToolDefinition } from './tools.ts';

export const GLOBAL_ASSETS_MCP_TOOL_CATEGORIES = {
  opentv_list_looks: 'asset',
  opentv_prefilter_global_assets: 'asset',
  opentv_resolve_looks: 'asset',
  opentv_assemble_keyframe: 'asset',
  opentv_upsert_global_asset: 'asset',
  opentv_upsert_global_look: 'asset',
  opentv_acknowledge_look_stale: 'asset',
  opentv_reconcile_global_assets: 'asset',
} satisfies Record<string, McpToolCategory>;

const projectInput = z.object({ projectId: z.string().min(1) });

async function getProjectScopedStore(deps: McpDeps, projectId: string, readOnly: boolean) {
  if (deps.canAccessProject && !deps.canAccessProject(projectId)) {
    throw new Error('Project not found.');
  }
  const project = await deps.projectStore.getProject(projectId);
  if (!readOnly && project.assetSystemVersion === 1) throw new Error('This project uses legacy material presets.');
  if (project.assetSystemVersion === 2 && await missingLibrary(project)) throw new Error(missingIndexMessage);
  return { store: new GlobalAssetStore(project.rootDir), assetSystemVersion: project.assetSystemVersion };
}

function makeTool<Shape extends McpToolDefinition['inputShape']>(
  name: string,
  title: string,
  description: string,
  inputShape: Shape,
  readOnlyHint: boolean,
  run: (
    args: z.infer<z.ZodObject<Shape>> & { projectId: string },
    store: GlobalAssetStore,
  ) => Promise<Record<string, unknown>>,
): McpToolDefinition {
  const toolInput = z.object(inputShape);
  return {
    name,
    title,
    description,
    inputShape: { ...inputShape, ...projectInput.shape },
    readOnlyHint,
    handler: async (args, deps) => {
      const { projectId } = projectInput.parse(args);
      const input = toolInput.parse(args);
      const { store, assetSystemVersion } = await getProjectScopedStore(deps, projectId, readOnlyHint);
      const result = await run({ ...input, projectId }, store);
      if (!readOnlyHint) await syncCanvasStaleFlags(deps.projectStore, projectId, store);
      return { projectId, assetSystemVersion, ...result };
    },
  };
}

export function createGlobalAssetsMcpTools(): McpToolDefinition[] {
  return [
    makeTool(
      'opentv_list_looks',
      'List Project Shared Assets & Looks',
      'Read the project-scoped shared asset & look library (<projectRoot>/global-assets/) as compact LLM-friendly text/json, or perform an exact lookup by key + scope. Returns empty when uninitialized with zero side effects.',
      {
        format: z.enum(['text', 'json']).optional(),
        baseIds: z.array(z.string().min(1)).optional(),
        includeDrafts: z.boolean().optional(),
        key: z.string().min(1).optional(),
        scope: z.enum(['global', 'episode']).optional(),
      },
      true,
      async (args, store) => {
        if (args.key) {
          const matches = (await store.listLooks({ scope: args.scope })).filter(l => l.key === normalizeLookKey(args.key!));
          const hit = matches.length === 1 ? matches[0] : undefined;
          return { ok: true, key: args.key, scope: args.scope, matches, hit: hit ?? null };
        }
        const filter = { baseIds: args.baseIds, includeDrafts: args.includeDrafts };
        if (args.format === 'text') {
          const text = await store.formatCompactMetaText(filter);
          return { ok: true, format: 'text', text };
        }
        const compact = await store.exportCompactMeta(filter);
        return { ok: true, format: 'json', ...compact };
      },
    ),

    makeTool(
      'opentv_prefilter_global_assets',
      'Prefilter Project Shared Assets by Shot Text',
      'Zero-LLM deterministic alias prefilter: finds candidate character, outfit, prop, and scene IDs in the project library mentioned in a shot description.',
      {
        text: z.string().min(1),
      },
      true,
      async (args, store) => {
        const result = await store.findCandidateAssets(args.text);
        return { ok: true, ...result };
      },
    ),

    makeTool(
      'opentv_resolve_looks',
      'Resolve Agent Look Match Decision',
      'Zero-LLM deterministic validator, deduplicator & single-candidate selector for an Agent-submitted LookMatchDecision. When multiple candidateLookIds fit, picks exactly one by continuity > readiness > default > latest.',
      {
        matchedLookIds: z.array(z.string()).default([]),
        candidateLookIds: z.array(z.string()).optional(),
        previousLookIds: z.array(z.string()).optional(),
        sceneId: z.string().nullable().optional(),
        needCreate: z.boolean().default(false),
        proposedNewLooks: z
          .array(
            z.object({
              role: z.string(),
              key: z.string(),
              components: z.object({
                base: z.string(),
                outfit: z.string().optional(),
                makeup: z.string().optional(),
              }),
              scope: z.enum(['global', 'episode']).optional(),
              reason: z.string().optional(),
            }),
          )
          .optional(),
        reason: z.string().optional(),
      },
      true,
      async (args, store) => {
        const resolved = await resolveAgentDecision(store, args as LookMatchDecision, {
          previousLookIds: args.previousLookIds,
        });
        return { ...resolved };
      },
    ),

    makeTool(
      'opentv_upsert_global_asset',
      'Upsert Project Shared Base Asset',
      'Save or update a recurring base character, prop, or scene in the project-scoped library (<projectRoot>/global-assets/). Store outfits as derived looks and shared uniforms or plot-critical clothing as props. Save text first. To add a user-requested image later, reuse the id and description with sourcePath and fileTarget.',
      {
        id: z.string().min(1).optional(),
        tier: z.enum(['scene', 'prop', 'character']),
        subKind: z.enum(['uniform', 'weapon', 'accessory', 'other']).optional(),
        roleLevel: z.enum(['lead', 'supporting']).optional(),
        name: z.string().min(1),
        aliases: z.array(z.string()).optional(),
        description: z.string().optional(),
        anchorPrompt: z.string().optional(),
        sourcePath: z.string().min(1).optional(),
        fileTarget: z.string().min(1).optional(),
        fileLabel: z.string().optional(),
      },
      false,
      async (args, store) => {
        let refImages: Array<{ path: string; label?: string }> | undefined;
        if (args.sourcePath && args.fileTarget) {
          const data = await readFile(args.sourcePath);
          const savedPath = await store.saveFile(args.fileTarget, data);
          refImages = [{ path: savedPath, ...(args.fileLabel ? { label: args.fileLabel } : {}) }];
        }
        const asset = await store.upsertAsset({
          id: args.id,
          tier: args.tier,
          subKind: args.subKind,
          roleLevel: args.roleLevel,
          name: args.name,
          aliases: args.aliases,
          description: args.description,
          anchorPrompt: args.anchorPrompt,
          selectImage: refImages?.[0],
        });
        return { ok: true, asset };
      },
    ),

    makeTool(
      'opentv_upsert_global_look',
      'Upsert Project Shared Derived Look',
      'Save or update a derived character look (base + outfit + makeup) in the project-scoped library (<projectRoot>/global-assets/). Supply the exact ID to update. Without it a distinct draft is created. Keys are for search only.',
      {
        id: z.string().min(1).optional(),
        baseId: z.string().min(1),
        role: z.string().min(1),
        name: z.string().min(1),
        description: z.string().optional(),
        key: z.string().min(1),
        components: z.object({
          base: z.string().min(1),
          outfit: z.string().optional(),
          makeup: z.string().optional(),
        }),
        scope: z.enum(['global', 'episode']).optional(),
        status: z.enum(['draft', 'confirmed']).optional(),
        isDefault: z.boolean().optional(),
        sourcePath: z.string().min(1).optional(),
        fileTarget: z.string().min(1).optional(),
      },
      false,
      async (args, store) => {
        let refImage: string | undefined;
        if (args.sourcePath && args.fileTarget) {
          const data = await readFile(args.sourcePath);
          refImage = await store.saveFile(args.fileTarget, data);
        }
        const look = await store.upsertLook({
          id: args.id,
          baseId: args.baseId,
          role: args.role,
          name: args.name,
          description: args.description,
          components: args.components,
          key: args.key,
          refImage,
          scope: args.scope,
          status: args.status,
          isDefault: args.isDefault,
        });
        return { ok: true, look };
      },
    ),

    makeTool(
      'opentv_assemble_keyframe',
      'Assemble Keyframe Plan (Read-Only)',
      'Build a Layer-2 keyframe assembly plan from Layer-0 assets and Layer-1 derived looks. Reads live anchorPrompt directly from parent assets (single source of truth), respects maxRefImages (default 12), reports overflow and lost files. Use inlineText alone. Write temporary changes in the image prompt. Resolve missing IDs before execution.',
      {
        shotPrompt: z.string().default(''),
        slots: z.array(
          z.object({
            slot: z.enum(['lead', 'scene', 'supporting', 'prop', 'extra']),
            lookId: z.string().min(1).optional(),
            assetId: z.string().min(1).optional(),
            inlineText: z.string().optional(),
          }),
        ),
        maxRefImages: z.number().int().min(1).max(64).optional(),
        stylePrompt: z.string().optional(),
      },
      true,
      async (args, store) => {
        const plan = await buildKeyframeAssemblyPlan(
          store,
          args.shotPrompt,
          args.slots as KeyframeSlotInput[],
          {
            maxRefImages: args.maxRefImages ?? DEFAULT_MAX_REF_IMAGES,
            stylePrompt: args.stylePrompt,
          },
        );
        return { ok: true, maxRefImages: args.maxRefImages ?? DEFAULT_MAX_REF_IMAGES, ...plan };
      },
    ),

    makeTool(
      'opentv_acknowledge_look_stale',
      'Acknowledge Stale Generated Look',
      'Confirm keeping an already-generated look image after a parent asset updated. Syncs parentVersions to current parent versions so the look leaves staleLookIds without altering refImage.',
      {
        lookId: z.string().min(1),
      },
      false,
      async (args, store) => {
        const look = await store.acknowledgeLookStale(args.lookId);
        const derived = await store.getDerivedIndex();
        return { ok: true, look, staleLookIds: derived.staleLookIds };
      },
    ),

    makeTool(
      'opentv_reconcile_global_assets',
      'Reconcile Project Shared Asset Index',
      'Scan files/ inside <projectRoot>/global-assets/, flag missing/untracked files and stale looks, and rebuild derived-index.json atomically.',
      {},
      false,
      async (_args, store) => {
        const report = await store.reconcileAndRebuildIndex();
        return { ...report };
      },
    ),
  ];
}
