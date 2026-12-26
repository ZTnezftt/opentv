import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildMatchPrompt, EVAL_CASES, scoreDecision } from '../scripts/eval-global-looks.ts';
import {
  buildKeyframeAssemblyPlan,
  captureKeyframeSourceSnapshot,
  checkKeyframeAndVideoStale,
  ensureLookImageWithDedup,
  resolveAgentDecision,
} from '../server/global-assets/agent.ts';
import { seedSampleGlobalLibrary } from '../server/global-assets/seed.ts';
import { GlobalAssetStore, normalizeLookKey } from '../server/global-assets/store.ts';

async function withTempStore(fn: (store: GlobalAssetStore) => Promise<void>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-global-assets-test-'));
  try {
    await fn(new GlobalAssetStore(dir));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('GlobalAssetStore (Phase 1)', () => {
  it('normalizes look keys consistently', () => {
    assert.equal(normalizeLookKey(' 主角 | 常服 |  腿伤 '), '主角|常服|腿伤');
    assert.equal(normalizeLookKey('主角||常服|'), '主角|常服');
  });

  it('supports asset CRUD with version bump and filtering', async () => {
    await withTempStore(async store => {
      const c1 = await store.upsertAsset({
        id: 'char-a',
        tier: 'character',
        roleLevel: 'lead',
        name: '林风',
        aliases: ['主角', '男主'],
        description: '冷峻剑客',
      });
      assert.equal(c1.version, 1);

      const c2 = await store.upsertAsset({
        id: 'char-a',
        tier: 'character',
        roleLevel: 'lead',
        name: '林风',
        description: '冷峻剑客，右眉带疤',
      });
      assert.equal(c2.version, 2);
      assert.deepEqual(c2.aliases, ['主角', '男主']);

      await store.upsertAsset({
        id: 'outfit-a',
        tier: 'prop',
        subKind: 'uniform',
        name: '玄色劲装',
        description: '黑色刺绣劲装',
      });

      assert.equal((await store.listAssets({ tier: 'character' })).length, 1);
      assert.equal((await store.listAssets({ tier: 'prop', subKind: 'uniform' })).length, 1);
      assert.equal(await store.deleteAsset('outfit-a'), true);
      assert.equal(await store.deleteAsset('non-existent'), false);
    });
  });

  it('updates looks by ID and keeps a single default per base', async () => {
    await withTempStore(async store => {
      await store.upsertAsset({
        id: 'char-a',
        tier: 'character',
        roleLevel: 'lead',
        name: '张三',
        description: '主角',
      });
      await store.upsertAsset({
        id: 'outfit-1',
        tier: 'prop',
        subKind: 'uniform',
        name: '常服',
        description: '灰色夹克',
      });

      const l1 = await store.upsertLook({
        baseId: 'char-a',
        role: '主角',
        name: '主角·常服',
        description: '默认常服',
        components: { base: 'char-a', outfit: 'outfit-1' },
        key: '主角 | 常服',
        scope: 'global',
        status: 'confirmed',
        isDefault: true,
      });
      assert.equal(l1.version, 1);
      assert.equal(l1.isDefault, true);

      // Reuse the ID when revising an existing look.
      const l2 = await store.upsertLook({
        id: l1.id,
        baseId: 'char-a',
        role: '主角',
        name: '主角·常服',
        description: '默认常服（新版）',
        components: { base: 'char-a', outfit: 'outfit-1' },
        key: '主角|常服',
        scope: 'global',
        status: 'confirmed',
      });
      assert.equal(l2.id, l1.id);
      assert.equal(l2.version, 2);
      assert.equal((await store.listLooks()).length, 1);

      // Adding another default in same base+scope clears the previous default flag.
      const l3 = await store.upsertLook({
        baseId: 'char-a',
        role: '主角',
        name: '主角·西装',
        description: '新默认西装',
        components: { base: 'char-a' },
        key: '主角|西装',
        scope: 'global',
        isDefault: true,
      });
      const hit = await store.getLookByKey('主角|常服');
      assert.equal(hit?.isDefault, false);
      assert.equal(l3.isDefault, true);
    });
  });

  it('handles concurrent look writes safely via file lock', async () => {
    await withTempStore(async store => {
      await store.upsertAsset({
        id: 'char-a',
        tier: 'character',
        roleLevel: 'lead',
        name: '张三',
        description: '主角',
      });
      await Promise.all(
        Array.from({ length: 8 }, (_, idx) =>
          store.upsertLook({
            baseId: 'char-a',
            role: '主角',
            name: `造型-${idx}`,
            description: `测试并发写入 ${idx}`,
            components: { base: 'char-a' },
            key: `主角|造型${idx}`,
            scope: 'global',
          }),
        ),
      );
      assert.equal((await store.listLooks()).length, 8);
    });
  });

  it('saves files safely and rejects path traversal', async () => {
    await withTempStore(async store => {
      const rel = await store.saveFile('looks/test.png', Buffer.from('fake-png'));
      assert.equal(rel, 'looks/test.png');
      assert.equal(
        store.resolveFilePath('looks/test.png'),
        path.join(store.filesDir, 'looks/test.png'),
      );
      assert.throws(() => store.resolveFilePath('../escape.png'));
    });
  });

  it('seeds sample library and exports compact LLM meta', async () => {
    await withTempStore(async store => {
      await seedSampleGlobalLibrary(store);
      const compact = await store.exportCompactMeta();
      assert.equal(compact.characters.length, 2);
      assert.equal(compact.props.length, 5);
      assert.equal(compact.scenes.length, 2);
      assert.equal(compact.looks.length, 5);

      const text = await store.formatCompactMetaText();
      assert.ok(text.includes('char-zhangsan'));
      assert.ok(text.includes('look-zs-injured'));
      assert.ok(text.includes('default'));
      assert.ok(!text.includes('looks/zs-injured.png'), 'compact meta should omit raw file paths');

      const prompt = buildMatchPrompt(text, EVAL_CASES[0].shotText);
      assert.ok(prompt.user.includes(EVAL_CASES[0].shotText));

      const passResult = scoreDecision(EVAL_CASES[0], {
        matchedLookIds: ['look-zs-default'],
        sceneId: 'scene-police-lobby',
        needCreate: false,
        reason: 'ok',
      });
      assert.equal(passResult.pass, true);
    });
  });

  it('resolves external Agent decisions deterministically without LLM', async () => {
    await withTempStore(async store => {
      await seedSampleGlobalLibrary(store);

      // Mixed hit + existing-key dedup + genuinely new combo
      const resolved = await resolveAgentDecision(store, {
        matchedLookIds: ['look-zs-default'],
        sceneId: 'scene-rooftop',
        needCreate: true,
        proposedNewLooks: [
          {
            role: '主角',
            key: ' 主角 | 常服 | 腿伤 ',
            components: { base: 'char-zhangsan', outfit: 'outfit-casual', makeup: '右腿绷带渗血' },
            scope: 'global',
          },
          {
            role: '李四',
            key: '李四|雨衣',
            components: { base: 'char-lisi', outfit: 'prop-raincoat' },
            scope: 'global',
          },
        ],
      });
      assert.equal(resolved.ok, true);
      assert.equal(resolved.matchedLooks.length, 1);
      assert.equal(resolved.scene?.id, 'scene-rooftop');
      assert.equal(resolved.dedupedExistingLooks.length, 1);
      assert.equal(resolved.dedupedExistingLooks[0].id, 'look-zs-injured');
      assert.equal(resolved.validatedNewLooks.length, 1);
      assert.equal(resolved.validatedNewLooks[0].normalizedKey, '李四|雨衣');

      // Rejects hallucinated IDs cleanly
      const bad = await resolveAgentDecision(store, {
        matchedLookIds: ['look-does-not-exist'],
        sceneId: 'char-zhangsan',
        needCreate: true,
        proposedNewLooks: [
          {
            role: '未知',
            key: '未知|常服',
            components: { base: 'char-ghost', outfit: 'outfit-missing' },
          },
        ],
      });
      assert.equal(bad.ok, false);
      assert.ok(bad.errors.some(e => e.includes('look-does-not-exist')));
      assert.ok(bad.errors.some(e => e.includes('char-zhangsan')));
      assert.ok(bad.errors.some(e => e.includes('char-ghost')));
    });
  });

  it('maintains derived index, detects stale looks & file drift, and prefilters aliases', async () => {
    await withTempStore(async store => {
      await seedSampleGlobalLibrary(store);

      // Save one referenced file and one untracked orphan file.
      await store.saveFile('looks/zs-default.png', Buffer.from('ok'));
      await store.saveFile('looks/orphan.png', Buffer.from('orphan'));

      // Bump parent character version -> dependent looks should become stale automatically.
      await store.upsertAsset({
        id: 'char-zhangsan',
        tier: 'character',
        roleLevel: 'lead',
        name: '张三',
        aliases: ['主角', '男主', '张警官'],
        description: '28岁男性，冷峻干练，新增右耳耳钉设定。',
      });

      const report = await store.reconcileAndRebuildIndex();
      assert.equal(report.ok, true);
      assert.equal(report.untrackedFileCount, 1);
      assert.deepEqual(report.derived.untrackedFiles, ['looks/orphan.png']);
      // 4 other seeded look images were never saved to disk.
      assert.equal(report.missingFileCount, 4);
      // All 3 looks for char-zhangsan should be flagged stale.
      assert.deepEqual(report.derived.staleLookIds.sort(), [
        'look-zs-default',
        'look-zs-injured',
        'look-zs-suit',
      ]);
      assert.equal(report.derived.looksByBase['char-zhangsan'].length, 3);
      assert.equal(report.derived.looksByOutfit['outfit-casual'].length, 3);

      // Zero-LLM prefilter using colloquial aliases.
      const candidates = await store.findCandidateAssets('男主裹着纱布走出派出所，路过天台');
      assert.deepEqual(candidates.characterIds, ['char-zhangsan']);
      assert.deepEqual(candidates.sceneIds.sort(), ['scene-police-lobby', 'scene-rooftop']);
      assert.ok(candidates.matchedTerms.includes('男主'));
      assert.ok(candidates.matchedTerms.includes('派出所'));
    });
  });

  it('isolates libraries per project directory', async () => {
    const rootA = await mkdtemp(path.join(os.tmpdir(), 'opentv-proj-a-'));
    const rootB = await mkdtemp(path.join(os.tmpdir(), 'opentv-proj-b-'));
    try {
      const storeA = new GlobalAssetStore(rootA);
      const storeB = new GlobalAssetStore(rootB);

      await storeA.upsertAsset({
        id: 'char-lead',
        tier: 'character',
        roleLevel: 'lead',
        name: '张三',
        description: '项目A现代刑侦男主',
      });
      await storeA.upsertLook({
        baseId: 'char-lead',
        role: '主角',
        name: '主角·常服',
        description: '灰色夹克',
        components: { base: 'char-lead' },
        key: '主角|常服',
      });

      assert.equal((await storeA.getLookByKey('主角|常服'))?.description, '灰色夹克');
      assert.equal(await storeB.getLookByKey('主角|常服'), undefined);
      assert.equal((await storeB.listAssets()).length, 0);
    } finally {
      await rm(rootA, { recursive: true, force: true });
      await rm(rootB, { recursive: true, force: true });
    }
  });

  it('supports editable anchorPrompt preserved across image backfill and triggers stale looks on edit', async () => {
    await withTempStore(async store => {
      const initial = await store.upsertAsset({
        id: 'char-zs',
        tier: 'character',
        roleLevel: 'lead',
        name: '张三',
        description: '主角',
        anchorPrompt: 'East Asian male detective, short black hair',
      });
      assert.equal(initial.anchorPrompt, 'East Asian male detective, short black hair');
      assert.equal(initial.version, 1);

      // Ungenerated look (no refImage) must NOT be flagged stale when parent updates.
      await store.upsertLook({
        id: 'look-zs-1',
        baseId: 'char-zs',
        role: '主角',
        name: '主角·常服',
        description: '常服',
        components: { base: 'char-zs' },
        key: '主角|常服',
      });

      // Already-generated look (has refImage) MUST be flagged stale when parent updates.
      await store.upsertLook({
        id: 'look-zs-img',
        baseId: 'char-zs',
        role: '主角',
        name: '主角·战损',
        description: '战损',
        components: { base: 'char-zs' },
        key: '主角|战损',
        refImage: 'looks/zs-battle.png',
      });

      // Backfilling refImages without anchorPrompt must preserve the anchorPrompt.
      const withImage = await store.upsertAsset({
        id: 'char-zs',
        tier: 'character',
        name: '张三',
        description: '主角',
        refImages: [{ path: 'chars/zs.png', label: '素体图' }],
      });
      assert.equal(withImage.anchorPrompt, 'East Asian male detective, short black hair');
      assert.equal(withImage.refImages.length, 1);

      // User edits anchorPrompt -> version bumps, compact reflects it, only generated look becomes stale.
      const edited = await store.upsertAsset({
        id: 'char-zs',
        tier: 'character',
        name: '张三',
        description: '主角',
        anchorPrompt: 'East Asian male detective, scar on left brow, sharp jawline',
      });
      assert.equal(edited.version, 3);
      const compact = await store.exportCompactMeta();
      assert.equal(
        compact.characters[0].anchorPrompt,
        'East Asian male detective, scar on left brow, sharp jawline',
      );
      const derived = await store.getDerivedIndex();
      assert.deepEqual(derived.staleLookIds, ['look-zs-img']);

      // Confirm keeping old image -> clears stale without touching refImage.
      const acked = await store.acknowledgeLookStale('look-zs-img');
      assert.equal(acked.refImage, 'looks/zs-battle.png');
      assert.equal(acked.parentVersions?.base, 3);
      const afterAck = await store.getDerivedIndex();
      assert.deepEqual(afterAck.staleLookIds, []);

      // Single source of truth: live assembly reads edited anchorPrompt directly from parent asset.
      const plan = await buildKeyframeAssemblyPlan(store, '近景', [
        { slot: 'lead', lookId: 'look-zs-1' },
      ]);
      assert.ok(plan.promptSegments.some(seg => seg.includes('scar on left brow')));
      const indexRaw = await store.readIndex();
      const storedLook = indexRaw.looks.find(l => l.id === 'look-zs-1');
      assert.equal('anchorPrompt' in (storedLook ?? {}), false);
    });
  });

  it('supports L0->L1->L2 symmetric derivation (character look + scene state + priority truncation)', async () => {
    await withTempStore(async store => {
      // L0: Anchors (lead, supporting, [待补图] extra, outfit, prop, scene)
      await store.upsertAsset({
        id: 'char-zs', tier: 'character', roleLevel: 'lead', name: '张三',
        description: '主角', anchorPrompt: 'lead detective short black hair',
        refImages: [{ path: 'chars/zs.png' }],
      });
      await store.upsertAsset({
        id: 'char-ls', tier: 'character', roleLevel: 'supporting', name: '李四',
        description: '配角', anchorPrompt: 'forensic doctor with glasses',
        refImages: [{ path: 'chars/ls.png' }],
      });
      await store.upsertAsset({
        id: 'char-xiaoer', tier: 'character', roleLevel: 'supporting', name: '小二',
        description: '客栈跑堂配角', anchorPrompt: 'young waiter smiling with teapot',
        refImages: [], // [待补图]
      });
      await store.upsertAsset({
        id: 'outfit-casual', tier: 'prop', subKind: 'uniform', name: '常服',
        description: '灰色夹克', anchorPrompt: 'dark gray hooded jacket',
        refImages: [{ path: 'props/casual.png' }],
      });
      await store.upsertAsset({
        id: 'prop-badge', tier: 'prop', subKind: 'accessory', name: '警徽',
        description: '金属警徽', anchorPrompt: 'metallic police badge',
        refImages: [{ path: 'props/badge.png' }],
      });
      await store.upsertAsset({
        id: 'scene-lobby', tier: 'scene', name: '警局大厅',
        description: '冷白荧光灯大厅', anchorPrompt: 'police station lobby cold light',
        refImages: [{ path: 'scenes/lobby.png' }],
      });

      // L1: Symmetric validation accepts BOTH character look AND scene state!
      const resolved = await resolveAgentDecision(store, {
        matchedLookIds: [],
        needCreate: true,
        proposedNewLooks: [
          { role: '主角', key: '主角|常服|腿伤', components: { base: 'char-zs', outfit: 'outfit-casual', makeup: 'leg bandage' } },
          { role: '场景', key: '警局大厅|被破坏', components: { base: 'scene-lobby', makeup: 'shattered glass, debris' } },
        ],
      });
      assert.equal(resolved.ok, true);
      assert.equal(resolved.validatedNewLooks.length, 2);

      // Persist L1 derived images
      await store.upsertLook({
        id: 'look-zs-inj', baseId: 'char-zs', role: '主角', name: '张三|常服|腿伤',
        description: '腿伤常服', key: '主角|常服|腿伤',
        components: { base: 'char-zs', outfit: 'outfit-casual', makeup: 'leg bandage' },
        refImage: 'looks/zs-inj.png', status: 'draft',
      });
      await store.upsertLook({
        id: 'look-ls', baseId: 'char-ls', role: '李四', name: '李四|白大褂',
        description: '白大褂', key: '李四|白大褂',
        components: { base: 'char-ls', makeup: 'white lab coat' },
        refImage: 'looks/ls.png', status: 'confirmed',
      });
      await store.upsertLook({
        id: 'look-lobby-wrecked', baseId: 'scene-lobby', role: '场景', name: '警局大厅|被破坏',
        description: '破损大厅', key: '警局大厅|被破坏',
        components: { base: 'scene-lobby', makeup: 'shattered glass, debris' },
        refImage: 'looks/lobby-wrecked.png', status: 'draft',
      });

      // Edit L0 scene anchorPrompt -> L1 scene state must become stale!
      await store.upsertAsset({
        id: 'scene-lobby', tier: 'scene', name: '警局大厅',
        description: '冷白荧光灯大厅', anchorPrompt: 'police station lobby cold rain blue light',
      });

      for (const file of ['looks/zs-inj.png', 'looks/lobby-wrecked.png', 'looks/ls.png', 'props/badge.png']) {
        await store.saveFile(file, Buffer.from('fixture'));
      }
      // L2: Keyframe assembly with maxRefImages = 2 (should keep lead + scene, demote supporting & prop)
      const plan = await buildKeyframeAssemblyPlan(
        store,
        'low angle confrontation shot',
        [
          { slot: 'extra', assetId: 'char-xiaoer' },
          { slot: 'prop', assetId: 'prop-badge' },
          { slot: 'supporting', lookId: 'look-ls' },
          { slot: 'scene', lookId: 'look-lobby-wrecked' },
          { slot: 'lead', lookId: 'look-zs-inj' },
        ],
        { maxRefImages: 2, stylePrompt: 'guofeng cyber comic' },
      );

      assert.deepEqual(plan.refImages.map(r => r.id), ['look-zs-inj', 'look-lobby-wrecked']);
      assert.deepEqual(plan.staleLookIds, ['look-lobby-wrecked']);
      assert.equal(plan.textOnlyItems.some(t => t.id === 'look-ls' && t.reason === 'truncated_by_limit'), true);
      assert.equal(plan.textOnlyItems.some(t => t.id === 'prop-badge' && t.reason === 'truncated_by_limit'), true);
      assert.equal(plan.textOnlyItems.some(t => t.id === 'char-xiaoer' && t.reason === 'no_image'), true);
      assert.ok(plan.promptSegments.some(s => s.includes('cold rain blue light')), 'L2 must read updated L0 anchorPrompt live');
    });
  });

  it('deterministically picks one look from multiple candidates (continuity > readiness > default)', async () => {
    await withTempStore(async store => {
      await store.upsertAsset({
        id: 'char-zs',
        tier: 'character',
        roleLevel: 'lead',
        name: '张三',
        description: '主角',
      });

      await store.upsertLook({
        id: 'look-pajama-cotton',
        baseId: 'char-zs',
        role: '张三',
        name: '旧棉睡衣',
        description: '洗旧纯棉 T 恤短裤，适合出租屋居家',
        components: { base: 'char-zs', makeup: 'worn cotton pajamas' },
        key: '张三|旧棉睡衣',
        refImage: 'looks/cotton.png',
        status: 'draft',
      });

      await store.upsertLook({
        id: 'look-pajama-silk',
        baseId: 'char-zs',
        role: '张三',
        name: '丝绸睡衣',
        description: '深蓝真丝长袖睡衣，适合豪宅卧室夜戏',
        components: { base: 'char-zs', makeup: 'navy silk pajamas' },
        key: '张三|丝绸睡衣',
        refImage: 'looks/silk.png',
        status: 'confirmed',
        isDefault: true,
      });

      // Without continuity context: confirmed + image + fresh beats draft.
      const res1 = await resolveAgentDecision(store, {
        matchedLookIds: [],
        candidateLookIds: ['look-pajama-cotton', 'look-pajama-silk'],
        needCreate: false,
      });
      assert.equal(res1.ok, true);
      assert.equal(res1.selectedLook?.id, 'look-pajama-silk');
      assert.deepEqual(res1.alternateLooks.map(l => l.id), ['look-pajama-cotton']);

      // With continuity context (previous shot used cotton pajamas): continuity wins!
      const res2 = await resolveAgentDecision(
        store,
        {
          matchedLookIds: [],
          candidateLookIds: ['look-pajama-cotton', 'look-pajama-silk'],
          needCreate: false,
        },
        { previousLookIds: ['look-pajama-cotton'] },
      );
      assert.equal(res2.selectedLook?.id, 'look-pajama-cotton');
      assert.deepEqual(res2.alternateLooks.map(l => l.id), ['look-pajama-silk']);
    });
  });

  it('ensures missing L1 look once under concurrent shots (in-flight dedup) then hits cache for L2', async () => {
    await withTempStore(async store => {
      await store.saveFile('chars/suwan.png', Buffer.from('base-suwan'));
      await store.upsertAsset({
        id: 'char-suwan',
        tier: 'character',
        roleLevel: 'lead',
        name: '苏晚',
        description: '女主',
        anchorPrompt: 'Young Chinese woman, subtle mole on left earlobe',
        refImages: [{ path: 'chars/suwan.png', label: '素体图' }],
      });

      let genCount = 0;
      const req = {
        key: '苏晚|婚纱|沾酒污',
        baseId: 'char-suwan',
        role: '苏晚',
        name: '婚纱·沾酒污',
        description: '整件婚纱前襟大片红酒污渍，本集持续出现',
        components: { base: 'char-suwan', makeup: 'white wedding dress heavily stained with red wine' },
        scope: 'episode' as const,
        fileTarget: 'looks/suwan-wedding-wine.png',
      };

      const generateFn = async ({ prompt, baseRefImages }: { prompt: string; baseRefImages: string[] }) => {
        genCount += 1;
        assert.ok(prompt.includes('subtle mole on left earlobe'));
        assert.ok(prompt.includes('red wine'));
        assert.deepEqual(baseRefImages, ['chars/suwan.png']);
        await new Promise(resolve => setTimeout(resolve, 25));
        return Buffer.from('generated-look-wine');
      };

      // Two concurrent shots both miss -> MUST generate exactly ONCE!
      const [shot5, shot6] = await Promise.all([
        ensureLookImageWithDedup(store, req, generateFn),
        ensureLookImageWithDedup(store, req, generateFn),
      ]);
      assert.equal(genCount, 1);
      assert.equal(shot5.look.id, shot6.look.id);
      assert.equal(shot5.look.scope, 'episode');
      assert.equal(shot5.look.status, 'draft');
      assert.equal(shot5.look.refImage, 'looks/suwan-wedding-wine.png');
      const outcomes = [shot5.outcome, shot6.outcome].sort();
      assert.deepEqual(outcomes, ['deduped_inflight', 'generated']);

      // Third shot hits cache immediately with zero generation cost!
      const shot7 = await ensureLookImageWithDedup(store, req, generateFn);
      assert.equal(genCount, 1);
      assert.equal(shot7.outcome, 'cache_hit');
      assert.equal(shot7.look.id, shot5.look.id);

      // Step 2: L2 keyframe assembly uses the newly generated L1 look image.
      const plan = await buildKeyframeAssemblyPlan(store, '走廊争执', [
        { slot: 'lead', lookId: shot7.look.id },
        { slot: 'extra', inlineText: '路过宾客惊愕回头' },
      ]);
      assert.equal(plan.refImages.length, 1);
      assert.equal(plan.refImages[0].path, 'looks/suwan-wedding-wine.png');
      assert.equal(plan.textOnlyItems[0].reason, 'inline');
    });
  });

  it('tracks non-cascading L0 -> L1 -> L2 -> L3 stale snapshots', async () => {
    await withTempStore(async store => {
      await store.upsertAsset({
        id: 'char-suwan',
        tier: 'character',
        roleLevel: 'lead',
        name: '苏晚',
        description: '女主',
        anchorPrompt: 'v1 anchor',
        refImages: [{ path: 'chars/suwan.png' }],
      });
      await store.upsertLook({
        id: 'look-suwan-wedding',
        baseId: 'char-suwan',
        role: '苏晚',
        name: '婚纱·正常',
        description: '干净白婚纱',
        components: { base: 'char-suwan' },
        key: '苏晚|婚纱|正常',
        refImage: 'looks/suwan-wedding.png',
        scope: 'global',
        status: 'confirmed',
      });

      const snapshot = await captureKeyframeSourceSnapshot(
        store,
        [{ slot: 'lead', lookId: 'look-suwan-wedding' }],
        'kf-take-1',
      );

      // Parent L0 edits anchorPrompt -> L1 generated look becomes stale.
      await store.upsertAsset({
        id: 'char-suwan',
        tier: 'character',
        name: '苏晚',
        description: '女主',
        anchorPrompt: 'v2 anchor with scar',
      });
      assert.deepEqual((await store.getDerivedIndex()).staleLookIds, ['look-suwan-wedding']);

      // User confirms KEEPING old L1 look (acknowledge) -> look.version does NOT bump, L3 video stays fresh!
      await store.acknowledgeLookStale('look-suwan-wedding');
      assert.deepEqual((await store.getDerivedIndex()).staleLookIds, []);
      const afterAck = await checkKeyframeAndVideoStale(store, snapshot, 'kf-take-1');
      assert.deepEqual(afterAck.changedLookIds, []);
      assert.deepEqual(afterAck.changedAssetIds, []);
      assert.equal(afterAck.keyframeStale, false);
      assert.equal(afterAck.videoStale, false);

      // User ACTUALLY regenerates L1 look -> look.version bumps, L2 keyframe detects changedLookIds!
      await store.upsertLook({
        id: 'look-suwan-wedding',
        baseId: 'char-suwan',
        role: '苏晚',
        name: '婚纱·正常',
        description: '干净白婚纱',
        components: { base: 'char-suwan' },
        key: '苏晚|婚纱|正常',
        refImage: 'looks/suwan-wedding-v2.png',
        scope: 'global',
        status: 'confirmed',
      });
      const afterRegen = await checkKeyframeAndVideoStale(store, snapshot, 'kf-take-1');
      assert.equal(afterRegen.keyframeStale, true);
      assert.deepEqual(afterRegen.changedLookIds, ['look-suwan-wedding']);
      assert.equal(afterRegen.videoStale, false);

      // Once L2 keyframe actually gets a new take -> L3 video becomes stale!
      const newSnapshot = await captureKeyframeSourceSnapshot(
        store,
        [{ slot: 'lead', lookId: 'look-suwan-wedding' }],
        'kf-take-2',
      );
      const afterNewKf = await checkKeyframeAndVideoStale(store, newSnapshot, 'kf-take-1');
      assert.equal(afterNewKf.keyframeStale, false);
      assert.equal(afterNewKf.videoStale, true);
    });
  });
});
