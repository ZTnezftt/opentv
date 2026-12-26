import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { extractProjectEntities } from '../server/projects/entities.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { GlobalAssetStore } from '../server/global-assets/store.ts';
import type { ProviderGatewayLike } from '../server/workflows/executor.ts';

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'global-workflow-'));
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Story' });
  const ga = new GlobalAssetStore(project.rootDir);
  const entities = [{ name: 'Lin', kind: 'character', identityPrompt: 'tall, scar', initialOutfit: 'white dress', visualPrompt: 'white dress' }];
  const providers = { generateText: async () => ({ text: JSON.stringify({ entities }) }) } as unknown as ProviderGatewayLike;
  return { project, canvas, ga, store, providers };
}

test('identity is separate from both the first costume and turnaround instructions', async () => {
  const { project, store, ga, providers } = await fixture();
  const result = await extractProjectEntities(store, providers, project.id, { createCharacterNodes: true });
  assert.match(result.createdNodes[0].data.prompt!, /bandeau/);
  assert.doesNotMatch(result.createdNodes[0].data.prompt!, /white dress/);
  await extractProjectEntities(store, providers, project.id);
  const { assets, looks } = await ga.readIndex();
  assert.equal(assets[0].anchorPrompt, 'tall, scar');
  assert.equal(looks.length, 1);
  assert.equal(looks[0].description, 'white dress');
  assert.equal(looks[0].refImage, undefined);
});

test('unmarked projects ignore derived caches and keep legacy extraction', async () => {
  const { project, store, ga, providers } = await fixture();
  assert.equal(project.assetSystemVersion, 2);
  const meta = path.join(project.rootDir, 'project.json');
  await writeFile(meta, JSON.stringify({ ...project, assetSystemVersion: undefined }));
  await ga.ensureLayout();
  await writeFile(ga.derivedIndexPath, '{}');
  const result = await extractProjectEntities(store, providers, project.id, { createCharacterNodes: true });
  assert.match(result.createdNodes[0].data.prompt!, /white dress/);
  assert.equal(existsSync(ga.indexPath), false);
  assert.equal(JSON.parse(await readFile(meta, 'utf8')).assetSystemVersion, 1);
});

import { Hono } from 'hono';
import { registerGlobalAssetsRoutes } from '../server/global-assets/routes.ts';
import { ensureLookImageWithDedup, buildKeyframeAssemblyPlan } from '../server/global-assets/agent.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { reviewRun, confirmRun } from '../server/workflows/run-review.ts';
import { exportProjectZip, importCanvasFromZip, importProjectZip } from '../server/projects/archive.ts';
import { makeValidPng } from './fixtures/media.ts';
import type { CanvasNode } from '../shared/types.ts';
import { rename } from 'node:fs/promises';

const png = makeValidPng(24, 32, 48, 64, 64);
const actor = { tier: 'character' as const, id: 'lin', name: 'Lin', anchorPrompt: 'short hair' };
const white = { id: 'white', baseId: 'lin', key: 'Lin|white', role: 'Lin', name: 'white',
  description: 'orchid sleeve', components: { base: 'lin', makeup: 'lipstick' } };
const slots = [{ slot: 'lead' as const, lookId: 'white' }];
const shot: CanvasNode = { id: 'shot', type: 'image', position: { x: 0, y: 0 },
  data: { label: 'Shot', nodeType: 'image', status: 'idle', globalAssetSlots: slots, prompt: 'walk left' } };

test('same key is searchable without merging designs, management edits preserve outstanding reviews', async () => {
  const { ga } = await fixture();
  await ga.upsertAsset(actor);
  await ga.upsertLook({ ...white, scope: 'episode', status: 'confirmed' });
  const backfill = await ga.upsertLook({ ...white, components: { base: 'lin' }, description: undefined, refImage: 'white.png' });
  assert.equal(backfill.description, 'orchid sleeve');
  assert.equal(backfill.components.makeup, 'lipstick');
  assert.equal(backfill.scope, 'episode');
  assert.equal(backfill.status, 'confirmed');
  assert.deepEqual(await ga.upsertLook(backfill), JSON.parse(JSON.stringify(backfill)));
  assert.equal((await ga.upsertAsset({ ...actor, aliases: ['lead'] })).version, 1);
  await ga.upsertAsset({ ...actor, anchorPrompt: 'scar' });
  assert.equal((await ga.upsertLook({ ...white, isDefault: true })).version, backfill.version);
  assert.deepEqual((await ga.getDerivedIndex()).staleLookIds, ['white']);
  const second = await ga.upsertLook({ ...white, id: undefined, description: 'pearls' });
  assert.notEqual(second.id, 'white');
  assert.equal(await ga.getLookByKey(white.key), undefined);
  assert.equal((await ga.getLookById('white'))?.description, white.description);
  const kept = await ga.acknowledgeLookStale('white');
  assert.equal(kept.sourceParentVersions?.base, 1);
  assert.equal(kept.parentVersions?.base, 2);
});

test('explicit shared uniform request retains styling, captures original parents and protects files', async () => {
  const { ga } = await fixture();
  await ga.upsertAsset(actor);
  await ga.upsertAsset({ tier: 'prop', name: 'uniform', id: 'u', description: 'uniform', refImages: [{ path: 'u.png' }] });
  const request = { ...white, scope: 'global' as const, components: { ...white.components, outfit: 'u' } };
  const a = await ensureLookImageWithDedup(ga, request, async input => {
    assert.match(input.prompt, /short hair, uniform, orchid sleeve, lipstick/);
    assert.deepEqual(input.outfitRefImages, ['u.png']);
    await ga.upsertAsset({ ...actor, anchorPrompt: 'scar' });
    return png;
  });
  assert.deepEqual((await ga.getDerivedIndex()).staleLookIds, ['white']);
  const b = await ensureLookImageWithDedup(ga, { ...request, id: 'other' }, async () => png);
  assert.notEqual(a.look.refImage, b.look.refImage);
  await assert.rejects(ga.saveFile(a.look.refImage!, Buffer.from('changed')), /already exists/);
  assert.deepEqual(await readFile(ga.resolveFilePath(a.look.refImage!)), png);
});

test('read-only preview reports ambiguous slots and never falls back from invalid IDs', async () => {
  const { ga } = await fixture();
  const plan = await buildKeyframeAssemblyPlan(ga, '', [{ ...slots[0], inlineText: 'mud' }]);
  assert.deepEqual(plan.missingIds, ['white']);
  assert.match(plan.errors[0], /inlineText/);
  assert.equal(existsSync(ga.rootDir), false);
});

test('shot requests use text, then the selected base, then the look, never implicit image creation', async () => {
  const { ga, store, project, canvas } = await fixture();
  const ids = [project.id, canvas.id] as const;
  await ga.upsertAsset(actor);
  await ga.upsertLook(white);
  await store.updateCanvas(...ids, { nodes: [shot] });
  const calls: { prompt: string; imagePaths?: string[]; mode?: string }[] = [];
  const executor = new WorkflowExecutor(store, { async generateImage(req: typeof calls[number]) {
    calls.push(req);
    if (calls.length === 2) await ga.upsertAsset({ ...actor, anchorPrompt: 'new scar' });
    return { model: 'offline', outputs: [{ buffer: png, mimeType: 'image/png' }] };
  } } as unknown as ProviderGatewayLike);
  await executor.runNode(...ids, shot.id);
  assert.equal(calls[0].imagePaths?.length ?? 0, 0);
  assert.match(calls[0].prompt, /orchid sleeve, lipstick/);
  assert.equal((await ga.getLookById('white'))?.refImage, undefined);
  await ga.saveFile('body.png', png);
  await ga.upsertAsset({ ...actor, refImages: [{ path: 'body.png' }] });
  await executor.runNode(...ids, shot.id);
  const getShot = async () => (await store.getCanvas(...ids)).nodes[0];
  assert.equal((await getShot()).data.globalAssetSnapshot?.assetVersions.lin, 2);
  assert.equal((await getShot()).data.stale, true);
  assert.match(calls[1].prompt, /Image 1: Lin \(identity only\)/);
  await ga.saveFile('white.png', png);
  await ga.upsertLook({ ...white, refImage: 'white.png' });
  await executor.runNode(...ids, shot.id);
  assert.match(calls[2].prompt, /Image 1: Lin \/ white/);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].imagePaths?.length, 1);
  assert.equal(calls[2].mode, 'image-to-image');
  await rename(ga.resolveFilePath('white.png'), ga.resolveFilePath('saved.png'));
  await assert.rejects(executor.runNode(...ids, shot.id), /Missing reference/);
  const doc = await store.getCanvas(...ids);
  const review = await reviewRun(store, ...ids, { nodeIds: [shot.id] }, doc.revision!, [], () => true, {} as never);
  const checked = confirmRun(review, { signature: review.signature, selections: {} }, doc, [], project);
  await executor.runNode(...ids, shot.id, { confirmedMissingImages: checked.confirmedMissingImages });
  assert.equal(calls.length, 4);
  assert.match(calls[3].prompt, /identity only/);
  assert.equal((await getShot()).data.globalAssetSnapshot?.missingImages?.length, 1);
  await assert.rejects(executor.runNode(...ids, shot.id), /Missing reference/);
  await rename(ga.resolveFilePath('saved.png'), ga.resolveFilePath('white.png'));
  await executor.runNode(...ids, shot.id);
  assert.equal(calls.length, 5);
  assert.match(calls[4].prompt, /Image 1: Lin \/ white/);
  const app = new Hono();
  registerGlobalAssetsRoutes(app, { store });
  const post = (suffix: string, body: unknown) => app.request('/projects/' + project.id + '/global-assets/' + suffix,
    { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
  const before = (await getShot()).data.globalAssetSnapshot;
  assert.equal((await post('looks', { ...white, description: 'pearl' })).status, 200);
  const flagged = await getShot();
  assert.equal(flagged.data.stale, true);
  assert.equal((await post('keep', { canvasId: canvas.id, nodeId: shot.id, outputId: flagged.data.outputAssets![0].id })).status, 200);
  assert.equal((await getShot()).data.stale, false);
  assert.deepEqual((await getShot()).data.globalAssetSnapshot, before);
});

test('canvas import checks dependencies before writing, full archives preserve modes and files', async () => {
  const { ga, store, project, canvas } = await fixture();
  await ga.upsertAsset(actor);
  await ga.upsertLook(white);
  await store.updateCanvas(project.id, canvas.id, { nodes: [shot] });
  const { buffer } = await exportProjectZip(store, project.id);
  const { project: target } = await store.createProject({ name: 'Other' });
  const meta = await readFile(path.join(target.rootDir, 'project.json'));
  await assert.rejects(importCanvasFromZip(store, target.id, buffer), /library conflict/);
  assert.deepEqual(await readFile(path.join(target.rootDir, 'project.json')), meta);
  assert.equal(existsSync(new GlobalAssetStore(target.rootDir).rootDir), false);
  await importCanvasFromZip(store, project.id, buffer);
  const restored = await importProjectZip(store, buffer);
  assert.equal(restored.project.assetSystemVersion, 2);
  assert.equal((await new GlobalAssetStore(restored.project.rootDir).getLookById('white'))?.description, white.description);
});

test('historical videos use the actual first frame in a batch and never inherit a different take’s source', async () => {
  const { project, canvas, ga, store } = await fixture();
  await ga.upsertAsset(actor);
  await ga.upsertLook(white);
  const ids = [project.id, canvas.id] as const;
  const image = (id: string) => ({ id, kind: 'image' as const, createdAt: '', relativePath: id + '.png', name: id });
  const frames = [image('a'), { ...image('b'), role: 'first_frame' as const }];
  const still = { ...shot, data: { ...shot.data, outputAssets: frames } };
  const takes = ['old', 'latest'].map(id => ({ id, createdAt: '', prompt: '', outputAssets: [
    { ...image(id), kind: 'video' as const, relativePath: id + '.mp4' },
  ] }));
  const video: CanvasNode = { id: 'video', type: 'video', position: shot.position, data: {
    label: 'Video', nodeType: 'video', status: 'idle', takeHistory: takes, activeTakeIndex: 1,
    sourceKeyframeTakeId: 'b', outputAssets: takes[1].outputAssets,
  } };
  const edges = [{ id: 'wire', source: shot.id, target: video.id }];
  const saved = await store.updateCanvas(...ids, { nodes: [still, video], edges });
  assert.ok(!saved.nodes[1].data.stale);
  const select = async (i: number) => {
    const { nodes } = await store.getCanvas(...ids);
    nodes[1].data.activeTakeIndex = i;
    nodes[1].data.outputAssets = takes[i].outputAssets;
    return (await store.updateCanvas(...ids, { nodes })).nodes[1].data;
  };
  const unknown = await select(0);
  assert.equal(unknown.sourceKeyframeTakeId, undefined);
  assert.equal(unknown.stale, true);
  const restored = await select(1);
  assert.equal(restored.sourceKeyframeTakeId, 'b');
  assert.ok(!restored.stale);
  assert.equal((await store.updateCanvas(...ids, { edges: [] })).nodes[1].data.stale, true);
  assert.ok(!(await store.updateCanvas(...ids, { edges })).nodes[1].data.stale);
});

test('review synchronization preserves concurrent canvas edits and does not write a no-op revision', async () => {
  const { syncCanvasStaleFlags } = await import('../server/global-assets/review.ts');
  const { project, canvas, ga, store } = await fixture();
  const ids = [project.id, canvas.id] as const;
  await ga.upsertAsset(actor);
  await ga.upsertLook(white);
  const output = { id: 'render', kind: 'image' as const, createdAt: '', relativePath: 'file.png', name: 'render' };
  await store.updateCanvas(...ids, { nodes: [{ ...shot, data: { ...shot.data, outputAssets: [output],
    globalAssetSnapshot: { keyframeTakeId: output.id, assetVersions: {}, lookVersions: { white: 1 } },
  } }] });
  await ga.upsertLook({ ...white, description: 'changed' });
  const sync = () => syncCanvasStaleFlags(store, project.id, ga);
  const change = (prompt: string) => store.mutateCanvas(...ids, current => ({
    patch: { nodes: current.nodes.map(n => ({ ...n, data: { ...n.data, prompt } })) }, meta: undefined,
  }));
  await Promise.all([change('first'), sync()]);
  const result = await store.getCanvas(...ids);
  assert.equal(result.nodes[0].data.prompt, 'first');
  assert.equal(result.nodes[0].data.stale, true);
  await Promise.all([sync(), change('second')]);
  const edited = await store.getCanvas(...ids);
  assert.equal(edited.nodes[0].data.prompt, 'second');
  await sync();
  assert.equal((await store.getCanvas(...ids)).revision, edited.revision);
});

test('a project with bindings and a lost primary index cannot silently start a blank library', async () => {
  const { project, canvas, ga, store, providers } = await fixture();
  await ga.upsertAsset(actor);
  await ga.upsertLook(white);
  await store.updateCanvas(project.id, canvas.id, { nodes: [shot] });
  await rename(ga.indexPath, ga.indexPath + '.bak');
  const metadata = path.join(project.rootDir, 'project.json');
  await writeFile(metadata, JSON.stringify({ ...project, assetSystemVersion: undefined }));
  assert.equal((await store.getProject(project.id)).assetSystemVersion, 2);
  await assert.rejects(extractProjectEntities(store, providers, project.id), /index is missing/);
  const app = new Hono();
  registerGlobalAssetsRoutes(app, { store });
  const url = '/projects/' + project.id + '/global-assets';
  assert.equal((await app.request(url)).status, 409);
  assert.equal((await app.request(url + '/looks', { method: 'POST', body: JSON.stringify(white) })).status, 409);
  assert.equal(existsSync(ga.indexPath), false);
  assert.deepEqual((await store.getCanvas(project.id, canvas.id)).nodes[0].data.globalAssetSlots, slots);
});

test('V2 director binds visible project records in one call, without legacy cast or automatic look generation', async () => {
  const { project, canvas, store, ga } = await fixture();
  const ids = [project.id, canvas.id] as const;
  await ga.upsertAsset(actor);
  await ga.saveFile('black.png', png);
  await ga.upsertLook({ ...white, id: 'black', name: 'black', key: 'Lin|black', refImage: 'black.png' });
  await ga.upsertLook(white);
  await ga.upsertAsset({ tier: 'scene', id: 'hall', name: 'Hall', description: 'ballroom' });
  await ga.upsertAsset({ tier: 'character', id: 'chen', name: 'Chen', anchorPrompt: 'blue eyes' });
  await store.updateProject(project.id, { entities: [{
    kind: 'character', id: 'old', name: 'Lin', description: '', visualPrompt: 'legacy pink dress', refAssetPath: 'missing.png',
  }] });
  await store.addNode(...ids, { id: 'director', type: 'director', data: { prompt: 'Lin meets Chen at the Hall.' } });
  const lock = { locked: true, characterIds: ['old'], stylePrompt: 'watercolor' };
  await store.updateCanvas(...ids, { consistencyLock: lock });
  const cast = [{ slot: 'lead', lookId: 'black' }, { slot: 'supporting', assetId: 'chen' }, { slot: 'scene', assetId: 'hall' }];
  const shots = [cast, slots, []].map((globalAssetSlots, i) => ({
    visualPrompt: 'shot ' + i, motionPrompt: 'motion ' + i, globalAssetSlots,
  }));
  let texts = 0;
  const images: string[] = [];
  const executor = new WorkflowExecutor(store, {
    async generateText({ prompt }) {
      texts++;
      assert.match(prompt, /"lookId":"black"/);
      assert.match(prompt, /"assetId":"hall"/);
      assert.doesNotMatch(prompt, /black\.png|legacy pink dress/);
      return { model: 'offline', text: JSON.stringify({ shots }) };
    },
    async generateImage(req) {
      images.push(req.prompt);
      assert.equal(req.imagePaths?.length, 1);
      assert.deepEqual(await readFile(req.imagePaths![0]), png);
      return { model: 'offline', outputs: [{ buffer: png, mimeType: 'image/png' }] };
    },
    async generateAudio() { throw new Error('unexpected audio'); },
    async generateVideo() { throw new Error('unexpected video'); },
  });
  await executor.runNode(...ids, 'director');
  const doc = await store.getCanvas(...ids);
  const panels = doc.nodes.filter(n => n.id.startsWith('shot-img'));
  assert.equal(texts, 1);
  assert.equal(images.length, 0);
  assert.deepEqual(doc.consistencyLock, { ...lock, characterIds: [] });
  assert.deepEqual(panels.map(n => n.data.globalAssetSlots ?? []), [cast, slots, []]);
  assert.deepEqual(panels.map(n => n.data.mode), ['image-to-image', 'text-to-image', 'text-to-image']);
  assert.deepEqual(doc.nodes.find(n => n.id === 'director')?.data.scriptShots?.[0].globalAssetSlots, cast);
  assert.equal((await ga.getLookById('white'))?.refImage, undefined);
  await executor.runNode(...ids, panels[0].id);
  assert.equal(images.length, 1);
  assert.match(images[0], /watercolor/);
  assert.match(images[0], /blue eyes/);
  assert.match(images[0], /ballroom/);
  assert.doesNotMatch(images[0], /legacy pink dress/);
});

test('director rejects invented or conflicting bindings before creating any nodes', async () => {
  const { project, canvas, store, ga } = await fixture();
  await ga.upsertAsset(actor);
  await ga.upsertLook(white);
  const ids = [project.id, canvas.id] as const;
  await store.addNode(...ids, { id: 'd', type: 'director', data: { prompt: 'Lin' } });
  for (const globalAssetSlots of [[{ slot: 'lead', lookId: 'invented' }], [...slots, { slot: 'lead', assetId: 'lin' }],
    [{ slot: 'scene', assetId: 'lin' }], [{ slot: 'lead', assetId: 'lin', inlineText: 'mud' }]]) {
    const executor = new WorkflowExecutor(store, {
      generateText: async () => ({ model: 'offline', text: JSON.stringify({ shots: [{ visualPrompt: 'outside', globalAssetSlots }] }) }),
    } as unknown as ProviderGatewayLike);
    await assert.rejects(executor.runNode(...ids, 'd'), /invalid globalAssetSlots/);
    assert.equal((await store.getCanvas(...ids)).nodes.length, 1);
  }
});

test('project mode and selected cast reach the agent without reintroducing legacy roles', async () => {
  const { buildTurnContext } = await import('../server/agents/turn-context.ts');
  const { project, canvas } = await fixture();
  const turn = buildTurnContext({
    project: { ...project, entities: [{ id: 'old', name: 'Old cast', kind: 'character', description: '', visualPrompt: '' }] },
    canvas: { ...canvas, nodes: [shot], consistencyLock: { locked: true, characterIds: ['old'], stylePrompt: 'ink' } },
    mode: 'plan', query: 'Review the cast', references: [], selectedNodeIds: [shot.id],
  });
  const context = JSON.parse(turn.match(/<project_context>(.*)<\/project_context>/)![1]);
  assert.equal(context.assetSystemVersion, 2);
  assert.deepEqual(context.consistencyLock.characters, []);
  assert.equal(context.consistencyLock.stylePrompt, 'ink');
  const graph = JSON.parse(turn.match(/<workspace_context>(.*)<\/workspace_context>/)![1]);
  assert.deepEqual(graph.nodes[0].globalAssetSlots, slots);
});

test('legacy Director ignores V2 fields and never reads the project library', async () => {
  const { project, canvas, store, ga } = await fixture();
  const ids = [project.id, canvas.id] as const;
  await writeFile(path.join(project.rootDir, 'project.json'), JSON.stringify({ ...project, assetSystemVersion: 1 }));
  await ga.ensureLayout();
  await writeFile(ga.indexPath, 'not a library');
  await store.addNode(...ids, { id: 'd', type: 'director', data: { prompt: 'An empty courtyard' } });
  const executor = new WorkflowExecutor(store, {
    async generateText({ prompt }) {
      assert.doesNotMatch(prompt, /globalAssetSlots/);
      const shots = [{ visualPrompt: 'Courtyard', globalAssetSlots: slots }];
      return { model: 'offline', text: JSON.stringify({ shots }) };
    },
    async generateImage() { throw new Error('unexpected image'); },
    async generateVideo() { throw new Error('unexpected video'); },
    async generateAudio() { throw new Error('unexpected audio'); },
  });
  await executor.runNode(...ids, 'd');
  const doc = await store.getCanvas(...ids);
  const image = doc.nodes.find(n => n.type === 'image')!;
  assert.equal(image.data.mode, 'text-to-image');
  assert.equal(image.data.globalAssetSlots, undefined);
  assert.equal(await readFile(ga.indexPath, 'utf8'), 'not a library');
});
