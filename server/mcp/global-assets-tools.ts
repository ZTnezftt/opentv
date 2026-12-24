import { readFile } from 'node:fs/promises';
import * as z from 'zod';
import {
  buildKeyframeAssemblyPlan,
  DEFAULT_MAX_REF_IMAGES,
  resolveAgentDecision,
  type KeyframeSlotInput,
  type LookMatchDecision,
} from '../global-assets/agent.ts';
import { GlobalAssetStore } from '../global-assets/store.ts';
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

const projectIdField = { projectId: z.string().min(1) };

async function getProjectScopedStore(deps: McpDeps, projectId: string): Promise<GlobalAssetStore> {
  if (deps.canAccessProject && !deps.canAccessProject(projectId)) {
    throw new Error('Project not found.');
  }
  const project = await deps.projectStore.getProject(projectId);
  return new GlobalAssetStore(project.rootDir);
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
  const shapeWithProject = { ...projectIdField, ...inputShape } as Shape & typeof projectIdField;
  return {
    name,
    title,
    description,
    inputShape: shapeWithProject,
    readOnlyHint,
    handler: async (args, deps) => {
      const input = z.object(shapeWithProject).parse(args);
      const store = await getProjectScopedStore(deps, input.projectId);
      const result = await run(input, store);
      return { projectId: input.projectId, ...result };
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
          const hit = await store.getLookByKey(args.key, args.scope ?? 'global');
          return { ok: true, key: args.key, scope: args.scope ?? 'global', hit: hit ?? null };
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
      'Save or update a recurring character (素体), prop (道具), or scene (场景) in the project-scoped library (<projectRoot>/global-assets/). Outfits normally live as derived looks under a character; use prop only for shared uniforms or plot-critical clothing. Supports two-stage sync: call without sourcePath first ([待补图]), then backfill with the same id + sourcePath/fileTarget ([有图]).',
      {
        id: z.string().min(1).optional(),
        tier: z.enum(['scene', 'prop', 'character']),
        subKind: z.enum(['uniform', 'weapon', 'accessory', 'other']).optional(),
        roleLevel: z.enum(['lead', 'supporting']).optional(),
        name: z.string().min(1),
        aliases: z.array(z.string()).optional(),
        description: z.string().default(''),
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
          refImages,
          source: 'user',
        });
        return { ok: true, asset };
      },
    ),

    makeTool(
      'opentv_upsert_global_look',
      'Upsert Project Shared Derived Look',
      'Save or update a derived character look (base + outfit + makeup) in the project-scoped library (<projectRoot>/global-assets/). Defaults to status=draft and deduplicates by normalized key+scope.',
      {
        id: z.string().min(1).optional(),
        baseId: z.string().min(1),
        role: z.string().min(1),
        name: z.string().min(1),
        description: z.string().default(''),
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
          scope: args.scope ?? 'global',
          status: args.status ?? 'draft',
          isDefault: args.isDefault,
        });
        return { ok: true, look };
      },
    ),

    makeTool(
      'opentv_assemble_keyframe',
      'Assemble Keyframe Plan (Read-Only)',
      'Build a Layer-2 keyframe assembly plan from Layer-0 assets and Layer-1 derived looks. Reads live anchorPrompt directly from parent assets (single source of truth), respects maxRefImages (default 12), demotes overflow/no-image/extras to textOnlyItems, and flags stale generated looks.',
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
