import { BRAND } from '../../shared/brand.ts';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { resolveModelAlias } from '../../shared/model-presets.ts';
import type {
  CanvasDocument,
  CanvasNode,
  ProjectMetadata,
  StoryEntity,
} from '../../shared/types.ts';
import { MissingProviderCredentialsError } from '../providers/errors.ts';
import { LinkError } from '../providers/link.ts';
import { emitEvent } from '../events.ts';
import { missingIndexMessage, missingLibrary } from '../global-assets/mode.ts';
import { GlobalAssetStore } from '../global-assets/store.ts';
import type { ProviderGatewayLike } from '../workflows/executor.ts';
import { CanvasRevisionConflictError, type ProjectStore, readJsonFile, writeJsonAtomic } from './store.ts';

const CAST_VOICES = ['Zephyr', 'Puck', 'Kore', 'Fenrir'] as const;

export interface ExtractEntitiesOptions {
  locale?: string;
  signal?: AbortSignal;
  onPersist?: () => void;
  text?: string;
  canvasId?: string;
  expectedRevision?: string;
  conversationKey?: string;
  createCharacterNodes?: boolean;
  createMaterialPresets?: boolean;
  model?: string;
}

export interface ExtractEntitiesResult {
  entities: StoryEntity[];
  project: ProjectMetadata;
  canvas?: CanvasDocument;
  createdNodes: CanvasNode[];
}

function extractJsonArrayOrObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const firstBrace = candidate.indexOf('{');
    const lastBrace = candidate.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
    }
    const firstBracket = candidate.indexOf('[');
    const lastBracket = candidate.lastIndexOf(']');
    if (firstBracket !== -1 && lastBracket > firstBracket) {
      return JSON.parse(candidate.slice(firstBracket, lastBracket + 1));
    }
    throw new Error('Entity extraction LLM output did not contain valid JSON');
  }
}

function deterministicFallbackEntities(text: string): StoryEntity[] {
  const entities: StoryEntity[] = [];
  const lower = text.toLowerCase();

  // Heuristic match for named characters or roles in Chinese / English scripts
  const matches = new Set<string>();
  const cnNames = text.match(/(?:侦探|剑客|黑客|主角|女主|男主|少女|总裁)?[林苏沈顾陈陆江叶秦白][\u4e00-\u9fa5]{1,2}/g) ?? [];
  for (const m of cnNames) {
    matches.add(m.replace(/^(侦探|剑客|黑客|主角|女主|男主|少女|总裁)/, ''));
  }

  let voiceIdx = 0;
  for (const name of matches) {
    if (entities.length >= 4) break;
    const voiceId = CAST_VOICES[voiceIdx % CAST_VOICES.length];
    voiceIdx += 1;
    entities.push({
      id: `ent-${randomUUID().slice(0, 6)}`,
      name,
      kind: 'character',
      description: `剧本核心角色「${name}」`,
      visualPrompt: `Consistent East Asian character ${name}, detailed facial features, distinctive wardrobe matching the story setting`,
      voiceId,
    });
  }

  if (entities.length === 0) {
    entities.push({
      id: `ent-${randomUUID().slice(0, 6)}`,
      name: lower.includes('cyber') || text.includes('长安') ? '沈清' : '林夜',
      kind: 'character',
      description: '主角（自动提取）',
      visualPrompt:
        'Consistent East Asian lead character, expressive eyes, cinematic tailored costume, clean reference portrait',
      voiceId: CAST_VOICES[0],
    });
  }

  entities.push({
    id: `ent-${randomUUID().slice(0, 6)}`,
    name: text.includes('长安') ? '赛博朱雀夜街' : '霓虹雨夜街头',
    kind: 'scene',
    description: '核心主场景环境',
    visualPrompt:
      'Atmospheric cinematic main scene backdrop, consistent architectural lighting and wet ground reflections',
  });

  return entities;
}

function normalizeEntities(raw: unknown): StoryEntity[] {
  const arr = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).entities)
      ? ((raw as Record<string, unknown>).entities as Array<Record<string, unknown>>)
      : [];

  let voiceCounter = 0;
  const out: StoryEntity[] = [];
  const seenNames = new Set<string>();

  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const name = String(rec.name ?? '').trim();
    if (!name || seenNames.has(name.toLowerCase())) continue;
    seenNames.add(name.toLowerCase());

    const rawKind = String(rec.kind ?? 'character').toLowerCase();
    const kind: StoryEntity['kind'] =
      rawKind === 'scene' || rawKind === 'location'
        ? 'scene'
        : rawKind === 'prop' || rawKind === 'item'
          ? 'prop'
          : 'character';

    const voiceId =
      kind === 'character'
        ? String(
            rec.voiceId && CAST_VOICES.includes(rec.voiceId as (typeof CAST_VOICES)[number])
              ? rec.voiceId
              : CAST_VOICES[voiceCounter++ % CAST_VOICES.length],
          )
        : undefined;

    out.push({
      id: String(rec.id || `ent-${randomUUID().slice(0, 6)}`),
      name,
      kind,
      description: String(rec.description || `${name}`),
      visualPrompt: String(
        rec.visualPrompt || rec.visual_prompt || rec.description || name,
      ),
      ...(kind === 'character' && typeof rec.identityPrompt === 'string' ? { identityPrompt: rec.identityPrompt.trim() } : {}),
      ...(kind === 'character' && typeof rec.initialOutfit === 'string' ? { initialOutfit: rec.initialOutfit.trim() } : {}),
      ...(voiceId ? { voiceId } : {}),
    });
  }

  return out;
}

export async function extractProjectEntities(
  store: ProjectStore,
  providers: ProviderGatewayLike,
  projectId: string,
  opts: ExtractEntitiesOptions = {},
): Promise<ExtractEntitiesResult> {
  const project = await store.getProject(projectId);
  const globalMode = project.assetSystemVersion === 2;
  if (globalMode && opts.createMaterialPresets !== false && await missingLibrary(project)) throw new Error(missingIndexMessage);
  const hasLibrary = !!store.userDataRoot;
  if (opts.createMaterialPresets && !hasLibrary) throw new Error('Material library not found');
  const targetCanvasId = opts.canvasId ?? project.activeCanvasId;
  let canvas = await store.getCanvas(project.id, targetCanvasId).catch(() => undefined);

  if (opts.expectedRevision && canvas?.revision !== opts.expectedRevision) {
    throw new CanvasRevisionConflictError(opts.expectedRevision, canvas?.revision ?? '');
  }
  const checkRevision = async () => {
    if (!opts.expectedRevision) return;
    const fresh = await store.getCanvas(project.id, targetCanvasId);
    if (fresh.revision !== opts.expectedRevision) {
      throw new CanvasRevisionConflictError(opts.expectedRevision, fresh.revision ?? '');
    }
  };
  let sourceText = (opts.text ?? '').trim();
  if (!sourceText && canvas) {
    const parts: string[] = [];
    for (const node of canvas.nodes) {
      if (node.type === 'text' || node.type === 'script' || node.type === 'director') {
        const snippet = (node.data.outputText || node.data.prompt || '').trim();
        if (snippet) parts.push(snippet);
        if (node.data.scriptShots?.length) {
          parts.push(
            node.data.scriptShots
              .map((s) => `${s.title}: ${s.scene} (${s.dialogue ?? ''})`)
              .join('\n'),
          );
        }
      }
    }
    sourceText = parts.join('\n\n').trim();
  }

  if (!sourceText) {
    sourceText = project.description || project.name;
  }

  // A project-only retry can reuse the saved links. Keep just the last digest
  // outside the project bundle, and invalidate it when the input or saved state changes.
  const receipt = !hasLibrary && opts.createCharacterNodes && canvas
    ? path.join(project.rootDir, '.opentv', 'entity-extraction.json') : undefined;
  const fingerprint = (entities: StoryEntity[]) => createHash('sha256').update(JSON.stringify([
    sourceText, opts.model, opts.conversationKey, canvas?.revision, entities,
  ])).digest('hex');
  if (receipt && project.entities?.length) {
    const last = await readJsonFile<string>(receipt).catch(() => undefined);
    opts.signal?.throwIfAborted();
    if (last === fingerprint(project.entities)) {
      return { entities: project.entities, project, canvas, createdNodes: [] };
    }
  }

  let extracted: StoryEntity[] = [];
  let modelSucceeded = false;
  try {
    const model = opts.model ? resolveModelAlias(opts.model) : undefined;
    opts.signal?.throwIfAborted();
    const llmRes = await providers.generateText({
      beforeDispatch: checkRevision,
      signal: opts.signal,
      model,
      conversationKey: opts.conversationKey,
      prompt: globalMode ? [
        'Extract characters, scenes and props from the story. Return only JSON.',
        'For characters put stable facial features and proportions in identityPrompt. Exclude wardrobe, makeup, pose and temporary states.',
        'Put the first outfit in initialOutfit, separately from identity. Use visualPrompt for scenes and props.',
        'Use a voiceId from Zephyr, Puck, Kore, Fenrir for each character.',
        '{"entities":[{"kind":"character","name":"Lin","description":"detective","identityPrompt":"tall, scar above right eyebrow","initialOutfit":"dark trench coat","voiceId":"Fenrir"}]}',
        sourceText,
      ].join('\n') : `请从以下剧本/创意文本中提取所有核心角色（character）、关键场景（scene）与重要道具（prop），并为每个角色生成用于保持跨镜头一致性的英文视觉提示词（visualPrompt）及分配音色（voiceId 仅从 Zephyr, Puck, Kore, Fenrir 中选择且不同角色尽量错开）：

${sourceText}

严格返回 JSON：{"entities":[{"name":"林夜","kind":"character","description":"黑风衣侦探，右眉骨微疤","visualPrompt":"East Asian male detective late 20s, dark trench coat, subtle scar above right eyebrow, damp black hair","voiceId":"Fenrir"}]}`,
      systemPrompt: globalMode ? `You are the ${BRAND.displayName} production designer. Separate identity from costume.` :
        `你是 ${BRAND.displayName} 影视制片美术总监。只输出合法 JSON 对象，确保 character 的 visualPrompt 精准、可直接用于角色三视图和分镜生成。`,
      responseFormatJson: true,
    });
    extracted = normalizeEntities(extractJsonArrayOrObject(llmRes.text));
    modelSucceeded = extracted.length > 0;
  } catch (error) {
    opts.signal?.throwIfAborted();
    if (error instanceof LinkError || error instanceof MissingProviderCredentialsError || error instanceof CanvasRevisionConflictError) throw error;
    extracted = deterministicFallbackEntities(sourceText);
  }

  opts.signal?.throwIfAborted();
  opts.onPersist?.();
  if (extracted.length === 0) {
    opts.signal?.throwIfAborted();
    extracted = deterministicFallbackEntities(sourceText);
  }

  await checkRevision();
  // Merge with existing entities by name (preserving existing refAssetPath / refNodeId if present)
  const merged = [...(project.entities ?? [])];
  for (const ent of extracted) {
    if (globalMode && ent.kind === 'character' && ent.identityPrompt) ent.visualPrompt = ent.identityPrompt;
    const idx = merged.findIndex(
      (e) => e.name.toLowerCase() === ent.name.toLowerCase() && e.kind === ent.kind,
    );
    if (idx >= 0) {
      merged[idx] = {
        ...merged[idx],
        ...ent,
        id: merged[idx].id,
        refAssetPath: merged[idx].refAssetPath,
        refNodeId: merged[idx].refNodeId,
      };
    } else {
      merged.push(ent);
    }
  }

  const createdNodes: CanvasNode[] = [];
  if (opts.createCharacterNodes && canvas) {
    const { views } = await store.creationNames(opts.locale);
    const characters = merged.filter((e) => e.kind === 'character');
    const charImgBinding = await providers
      .resolveNodeModelBinding?.({ nodeType: 'image', mode: 'text-to-image', aspectRatio: '16:9' })
      .catch(() => undefined);
    const newNodes: CanvasNode[] = [];
    for (let i = 0; i < characters.length; i++) {
      const char = characters[i];
      if (char.refNodeId && canvas.nodes.some((n) => n.id === char.refNodeId)) {
        continue;
      }
      const nodeId = `char-${randomUUID().slice(0, 6)}`;
      const node: CanvasNode = {
        id: nodeId,
        type: 'image',
        position: {
          x: 100 + i * 320,
          y: -220,
        },
        data: {
          label: `${views} · ${char.name}`,
          nodeType: 'image',
          status: 'idle',
          mode: 'text-to-image',
          ...(charImgBinding?.model ? { model: charImgBinding.model } : {}),
          ...(charImgBinding?.providerId ? { providerId: charImgBinding.providerId } : {}),
          aspectRatio: '16:9',
          ...(charImgBinding?.reconciledParams ?? {}),
          prompt: globalMode
            ? [char.identityPrompt || char.name, 'Neutral standing character turnaround, front, side and back views, plain background, neutral expression, no accessories. For known adults only: men wear solid shorts, women wear a solid bandeau and shorts. Otherwise use simple age-appropriate everyday clothes.'].join('. ')
            : `Character turnaround reference sheet (front view, side profile, back view) on clean neutral studio background, ${char.visualPrompt}, ultra detailed, consistent design`,
        },
      };
      char.refNodeId = nodeId;
      newNodes.push(node);
      createdNodes.push(node);
    }

    if (newNodes.length > 0) {
      opts.signal?.throwIfAborted();
      canvas = await store.updateCanvas(project.id, canvas.id, {
        nodes: [...canvas.nodes, ...newNodes],
      }, { expectedRevision: opts.expectedRevision });
      emitEvent({
        type: 'canvas:updated',
        projectId: project.id,
        canvasId: canvas.id,
        payload: { canvas },
      });
    }
  }

  if (!globalMode && hasLibrary && opts.createMaterialPresets !== false) {
    const existingMaterials = await store.listMaterials('character');
    for (const ent of merged.filter((e) => e.kind === 'character')) {
      const exists = existingMaterials.some(
        (m) => m.name.toLowerCase() === ent.name.toLowerCase(),
      );
      if (!exists) {
        opts.signal?.throwIfAborted();
        await store.createUserMaterial({
          category: 'character',
          name: ent.name,
          nameEn: ent.name,
          description: ent.description,
          promptSnippet: ent.visualPrompt,
          tags: ['角色提取', ent.voiceId ?? 'Zephyr'],
          aspectHint: project.aspectRatio,
          characterSheet: {
            appearance: ent.description,
            wardrobe: ent.visualPrompt,
            voiceStyle: ent.voiceId,
          },
        });
      }
    }
  }

  if (globalMode && opts.createMaterialPresets !== false) {
    const globalStore = new GlobalAssetStore(project.rootDir);
    const existingAssets = await globalStore.listAssets();
    for (const ent of merged) {
      const anchor = ent.kind === 'character' ? ent.identityPrompt || ent.name : ent.visualPrompt;
      const existing = existingAssets.find(
        (a) =>
          a.id === ent.id ||
          (a.tier === ent.kind && a.name.toLowerCase() === ent.name.toLowerCase()),
      );
      if (!existing) {
        opts.signal?.throwIfAborted();
        await globalStore.upsertAsset({
          id: ent.id,
          tier: ent.kind,
          ...(ent.kind === 'character' ? { roleLevel: 'lead' as const } : {}),
          name: ent.name,
          description: ent.description,
          anchorPrompt: anchor,
          refImages: [],
          source: 'user',
        });
      } else if (!existing.anchorPrompt && (ent.kind !== 'character' || ent.identityPrompt)) {
        // Fill anchorPrompt only if user hasn't set one; preserve existing refImages.
        opts.signal?.throwIfAborted();
        await globalStore.upsertAsset({
          id: existing.id,
          tier: existing.tier,
          name: existing.name,
          description: existing.description || ent.description,
          anchorPrompt: anchor,
        });
      }
      if (ent.kind === 'character' && ent.initialOutfit) {
        const baseId = existing?.id ?? ent.id;
        const digest = createHash('sha256').update(JSON.stringify([baseId, ent.initialOutfit])).digest('hex');
        const id = `initial-${digest}`;
        if (!await globalStore.getLookById(id)) {
          await globalStore.upsertLook({
            id, baseId, role: ent.name, name: ent.initialOutfit, description: ent.initialOutfit,
            key: `${ent.name}|${ent.initialOutfit}`, components: { base: baseId }, scope: 'global', status: 'draft',
          });
        }
      }
    }
  }

  opts.signal?.throwIfAborted();
  const updatedProject = await store.updateProject(project.id, {
    entities: merged,
  });
  if (receipt && modelSucceeded) {
    // A missing retry receipt must never turn a committed extraction into an error.
    await writeJsonAtomic(receipt, fingerprint(merged)).catch(() => undefined);
  }
  emitEvent({
    type: 'project:updated',
    projectId: updatedProject.id,
    payload: { project: updatedProject },
  });

  return {
    entities: merged,
    project: updatedProject,
    canvas,
    createdNodes,
  };
}
