import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { resolveAgentDecision } from '../server/global-assets/agent.ts';
import { seedSampleGlobalLibrary } from '../server/global-assets/seed.ts';
import { GlobalAssetStore } from '../server/global-assets/store.ts';
import { buildMatchPrompt, EVAL_CASES, type EvalCase, type EvalCategory } from './fixtures/global-look-cases.ts';

export { buildMatchPrompt, EVAL_CASES, type EvalCase, type EvalCategory };

const id = z.string().trim().min(1);
const decisionSchema = z.object({
  matchedLookIds: z.array(id),
  sceneId: id.nullish(),
  needCreate: z.boolean(),
  proposedNewLooks: z.array(z.object({
    role: id,
    key: id,
    components: z.object({ base: id, outfit: id.optional(), makeup: z.string().optional() }),
    reason: z.string().optional(),
  })).optional(),
  reason: z.string().optional(),
});

export type LlmMatchDecision = z.infer<typeof decisionSchema>;

export function scoreDecision(testCase: EvalCase, decision: LlmMatchDecision): {
  pass: boolean;
  looksMatch: boolean;
  createMatch: boolean;
  sceneMatch: boolean;
} {
  const expectedSet = new Set(testCase.expectedMatchedLookIds);
  const actualSet = new Set(decision.matchedLookIds);
  const looksMatch =
    decision.matchedLookIds.length === actualSet.size && expectedSet.size === actualSet.size && [...expectedSet].every(id => actualSet.has(id));
  const proposals = decision.proposedNewLooks ?? [];
  const createMatch = decision.needCreate === testCase.expectedNeedCreate &&
    (testCase.expectedNeedCreate
      ? proposals.length === 1 && proposals[0].components.base === testCase.expectedNewBaseId
      : proposals.length === 0);
  const sceneMatch = (decision.sceneId ?? undefined) === testCase.expectedSceneId;
  return {
    pass: looksMatch && createMatch && sceneMatch,
    looksMatch,
    createMatch,
    sceneMatch,
  };
}

function parseJsonObject(text: string): LlmMatchDecision {
  const trimmed = text.trim();
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  return decisionSchema.parse(JSON.parse(unfenced));
}

function estimateTokens(text: string): number {
  // Rough mixed CJK/ASCII estimate: ~1.5 chars per token for Chinese-heavy meta.
  return Math.ceil(text.length / 1.5);
}

// Predictions are external inputs, keyed by case ID. Never fill missing answers from labels.
export function parsePredictions(raw: unknown): Map<string, LlmMatchDecision> {
  const predictions = new Map(Object.entries(z.record(id, decisionSchema).parse(raw)));
  const expected = new Set(EVAL_CASES.map(tc => tc.id));
  for (const key of predictions.keys()) {
    if (!expected.has(key)) throw new Error(`Unexpected prediction: ${key}`);
  }
  for (const key of expected) {
    if (!predictions.has(key)) throw new Error(`Missing prediction: ${key}`);
  }
  return predictions;
}

export async function retrieveCandidates(store: GlobalAssetStore, shotText: string) {
  const { characterIds, sceneIds, propIds } = await store.findCandidateAssets(shotText);
  const looks = await Promise.all(characterIds.map(baseId => store.listLooks({ baseId })));
  return { characterIds, sceneIds, propIds, lookIds: looks.flat().map(look => look.id) };
}

async function callOpenAiCompatible(
  request: typeof fetch,
  baseUrl: string,
  apiKey: string,
  model: string,
  system: string,
  user: string,
): Promise<{ decision: LlmMatchDecision; latencyMs: number; totalTokens?: number }> {
  const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const started = Date.now();
  const res = await request(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    }),
  });
  const latencyMs = Date.now() - started;
  if (!res.ok) {
    throw new Error(`LLM request failed (${res.status})`);
  }
  const json = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    usage?: { total_tokens?: number };
  };
  const content = json.choices?.[0]?.message?.content ?? '';
  return {
    decision: parseJsonObject(content),
    latencyMs,
    totalTokens: json.usage?.total_tokens,
  };
}

export async function runEvaluation(argv: string[], env: NodeJS.ProcessEnv, request: typeof fetch, log: (s: string) => void) {
  const { values } = parseArgs({ args: argv, options: {
    live: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, predictions: { type: 'string' },
    'store-dir': { type: 'string' }, model: { type: 'string' }, 'base-url': { type: 'string' },
  } });
  if ([values.live, values['dry-run'], values.predictions !== undefined].filter(Boolean).length > 1) {
    throw new Error('Choose only one of --live, --dry-run or --predictions.');
  }
  const predictions = values.predictions === undefined
    ? undefined : parsePredictions(JSON.parse(await readFile(values.predictions, 'utf8')));
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-global-eval-'));
  try {
    const store = new GlobalAssetStore(root);
    if (values['store-dir']) {
      // The prefilter may rebuild derived indexes. Keep evaluation writes in the scratch library.
      await store.ensureLayout();
      await copyFile(new GlobalAssetStore(values['store-dir']).indexPath, store.indexPath);
    } else {
      await seedSampleGlobalLibrary(store);
    }

    if (!values.live && !predictions) {
      log('[Mode] dry-run: local alias retrieval only. No model decisions or accuracy scores.');
      for (const tc of EVAL_CASES) {
        const candidates = await retrieveCandidates(store, tc.shotText);
        log(`[Candidates] ${tc.id} ${JSON.stringify(candidates)}`);
      }
      return;
    }

    const model = values.model || env.EVAL_MODEL || 'deepseek-chat';
    const baseUrl = values['base-url'] || env.OPENAI_COMPATIBLE_BASE_URL || (env.DEEPSEEK_API_KEY ? 'https://api.deepseek.com/v1' : '');
    const apiKey = env.OPENAI_COMPATIBLE_API_KEY || env.DEEPSEEK_API_KEY || '';
    if (values.live && (!baseUrl || !apiKey)) {
      throw new Error('Live mode requires OPENAI_COMPATIBLE_BASE_URL + OPENAI_COMPATIBLE_API_KEY (or DEEPSEEK_API_KEY).');
    }
    log(predictions ? '[Mode] offline replay of submitted predictions' : `[Mode] live (${model})`);
    const compact = await store.formatCompactMetaText();
    if (values.live) log(`[Meta Stats] chars=${compact.length}, estTokens≈${estimateTokens(compact)}`);
    const stats = new Map<EvalCategory, { passed: number; total: number }>();
    let totalPassed = 0;
    let totalLatency = 0;
    let totalTokens = 0;
    for (const tc of EVAL_CASES) {
      let decision: LlmMatchDecision;
      if (predictions) {
        decision = predictions.get(tc.id)!;
      } else {
        const { system, user } = buildMatchPrompt(compact, tc.shotText);
        const out = await callOpenAiCompatible(request, baseUrl, apiKey, model, system, user);
        decision = out.decision;
        totalLatency += out.latencyMs;
        totalTokens += out.totalTokens ?? 0;
      }
      const result = scoreDecision(tc, decision);
      const resolved = await resolveAgentDecision(store, decision);
      const valid = resolved.ok && resolved.dedupedExistingLooks.length === 0;
      const passed = result.pass && valid;
      const cat = stats.get(tc.category) ?? { passed: 0, total: 0 };
      cat.total++;
      if (passed) {
        cat.passed++;
        totalPassed++;
      }
      stats.set(tc.category, cat);
      log(`[${passed ? 'PASS' : 'FAIL'}] ${tc.id} (${tc.category}) | looks=${result.looksMatch} create=${result.createMatch} scene=${result.sceneMatch} valid=${valid}`);
      if (!passed) {
        log(`  expected: looks=${JSON.stringify(tc.expectedMatchedLookIds)} create=${tc.expectedNeedCreate} scene=${tc.expectedSceneId ?? '-'}`);
        log(`  actual:   looks=${JSON.stringify(decision.matchedLookIds)} create=${decision.needCreate} scene=${decision.sceneId ?? '-'}`);
        for (const error of resolved.errors) log('  ' + error);
        if (resolved.dedupedExistingLooks.length) log('  Proposed a look already present in the library.');
      }
    }
    log('=== Summary ===');
    for (const [cat, s] of stats) log(`- ${cat.padEnd(16)} ${s.passed}/${s.total}`);
    log(`- TOTAL            ${totalPassed}/${EVAL_CASES.length} (${Math.round((totalPassed / EVAL_CASES.length) * 100)}%)`);
    if (values.live) {
      log(`- AVG LATENCY      ${Math.round(totalLatency / EVAL_CASES.length)} ms`);
      log(`- TOTAL TOKENS     ${totalTokens}`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const env = args.includes('--live') ? (await import('../server/providers/store.ts')).rawProcessEnv() : {};
  runEvaluation(args, env, fetch, console.log).catch(err => {
    console.error(err);
    process.exitCode = 1;
  });
}
