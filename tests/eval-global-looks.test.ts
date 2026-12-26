import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EVAL_CASES, parsePredictions, runEvaluation, scoreDecision } from '../scripts/eval-global-looks.ts';
import { GlobalAssetStore } from '../server/global-assets/store.ts';

const offline = async () => { throw new Error('Unexpected network request'); };
const noMatch = { matchedLookIds: [], needCreate: false };
const answers = () => Object.fromEntries(EVAL_CASES.map(tc => [tc.id, noMatch]));

test('dry runs report actual candidates, with no model score or changes to the supplied project', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'eval-dry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new GlobalAssetStore(dir);
  await store.upsertAsset({ id: 'custom', tier: 'character', name: '张三', description: 'Fixture' });
  await store.upsertLook({
    id: 'only-here', baseId: 'custom', role: 'lead', name: 'casual', description: 'Fixture',
    components: { base: 'custom' }, key: 'lead|casual',
  });
  await rm(store.derivedIndexPath, { force: true });
  const logs: string[] = [];
  await runEvaluation(['--store-dir', dir], {}, offline, line => logs.push(line));
  assert.equal(logs.filter(line => line.startsWith('[Candidates]')).length, EVAL_CASES.length);
  assert.match(logs[1], /only-here/);
  assert.doesNotMatch(logs.join(' '), /PASS|FAIL|TOTAL|look-zs-default/);
  assert.ok(!(await readdir(store.rootDir)).includes(path.basename(store.derivedIndexPath)));
});

test('offline replay scores independent predictions, including wrong answers and invalid asset IDs', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'eval-replay-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'answers.json');
  await writeFile(file, JSON.stringify({
    ...answers(),
    'exact-1': { matchedLookIds: ['look-zs-default'], sceneId: 'scene-police-lobby', needCreate: false },
    'new-1': { matchedLookIds: [], sceneId: 'scene-rooftop', needCreate: true, proposedNewLooks: [
      { role: 'lead', key: 'lead|absent', components: { base: 'char-zhangsan', outfit: 'absent' } },
    ] },
  }));
  const logs: string[] = [];
  await runEvaluation(['--predictions', file], {}, offline, line => logs.push(line));
  assert.match(logs.join('\n'), /\[PASS\] exact-1/);
  assert.match(logs.join('\n'), /\[FAIL\] new-1 .*valid=false/);
  assert.equal(logs.filter(line => line.startsWith('[PASS]')).length, 1);
  assert.equal(logs.filter(line => line.startsWith('[FAIL]')).length, EVAL_CASES.length - 1);
});

test('invalid inputs cannot silently supply correct answers or opt into network calls', async () => {
  assert.throws(() => parsePredictions({}), /Missing prediction/);
  assert.throws(() => parsePredictions({ ...answers(), extra: noMatch }), /Unexpected prediction/);
  assert.throws(() => parsePredictions({ ...answers(), 'exact-1': { ...noMatch, needCreate: 'false' } }), /boolean/);
  await assert.rejects(runEvaluation(['--dry-run', '--live'], {}, offline, () => {}), /Choose only one/);
  await assert.rejects(runEvaluation(['--predictions', 'a', '--live'], {}, offline, () => {}), /Choose only one/);
});

test('scoring rejects duplicate matches, invented scenes and proposals for the wrong character', () => {
  const shot = EVAL_CASES.find(tc => tc.id === 'def-2')!;
  const choice = { matchedLookIds: ['look-ls-default'], needCreate: false };
  assert.equal(scoreDecision(shot, choice).pass, true);
  assert.equal(scoreDecision(shot, { ...choice, sceneId: 'scene-rooftop' }).pass, false);
  assert.equal(scoreDecision(shot, { ...choice, matchedLookIds: [...choice.matchedLookIds, ...choice.matchedLookIds] }).pass, false);
  const newLook = EVAL_CASES.find(tc => tc.id === 'new-2')!;
  const propose = (base: string) => ({ ...noMatch, needCreate: true, proposedNewLooks: [
    { role: 'lead', key: 'lead|coat', components: { base } },
  ] });
  assert.equal(scoreDecision(newLook, propose('char-lisi')).pass, false);
  assert.equal(scoreDecision(newLook, propose('char-zhangsan')).pass, true);
});
