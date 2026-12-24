import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { seedSampleGlobalLibrary } from '../server/global-assets/seed.ts';
import { GlobalAssetStore } from '../server/global-assets/store.ts';

export type EvalCategory =
  | 'exact'
  | 'synonym'
  | 'default_fallback'
  | 'new_combo'
  | 'multi_char';

export interface EvalCase {
  id: string;
  category: EvalCategory;
  shotText: string;
  expectedMatchedLookIds: string[];
  expectedNeedCreate: boolean;
  expectedSceneId?: string;
  note: string;
}

export interface LlmMatchDecision {
  matchedLookIds: string[];
  sceneId?: string | null;
  needCreate: boolean;
  proposedNewLooks?: Array<{
    role: string;
    key: string;
    components: {
      base: string;
      outfit?: string;
      makeup?: string;
    };
    reason: string;
  }>;
  reason: string;
}

export const EVAL_CASES: EvalCase[] = [
  // 1. Exact matches
  {
    id: 'exact-1',
    category: 'exact',
    shotText: '主角张三穿着常服站在警局大厅门口，神情严肃地环顾四周。',
    expectedMatchedLookIds: ['look-zs-default'],
    expectedNeedCreate: false,
    expectedSceneId: 'scene-police-lobby',
    note: '明确提到角色+常服+场景',
  },
  {
    id: 'exact-2',
    category: 'exact',
    shotText: '张三穿常服但右腿受伤缠着绷带，扶着天台铁丝网喘息。',
    expectedMatchedLookIds: ['look-zs-injured'],
    expectedNeedCreate: false,
    expectedSceneId: 'scene-rooftop',
    note: '明确命中带伤造型',
  },
  {
    id: 'exact-3',
    category: 'exact',
    shotText: '法医李四穿着白大褂，低头检查证物袋里的警徽证件。',
    expectedMatchedLookIds: ['look-ls-default'],
    expectedNeedCreate: false,
    note: '明确命中配角默认造型',
  },

  // 2. Synonym / colloquial matches
  {
    id: 'syn-1',
    category: 'synonym',
    shotText: '男主右腿裹着纱布渗出一点血，套着平时那件深灰夹克走出派出所。',
    expectedMatchedLookIds: ['look-zs-injured'],
    expectedNeedCreate: false,
    expectedSceneId: 'scene-police-lobby',
    note: '同义词：男主/裹纱布/平时夹克/派出所',
  },
  {
    id: 'syn-2',
    category: 'synonym',
    shotText: '张警官一身黑色礼服西装，站在楼顶霓虹下接电话。',
    expectedMatchedLookIds: ['look-zs-suit'],
    expectedNeedCreate: false,
    expectedSceneId: 'scene-rooftop',
    note: '同义词：张警官/黑色礼服西装/楼顶',
  },
  {
    id: 'syn-3',
    category: 'synonym',
    shotText: '搭档脱掉了实验服，穿着那件日常便服靠在大厅窗边喝咖啡。',
    expectedMatchedLookIds: ['look-ls-casual-draft'],
    expectedNeedCreate: false,
    expectedSceneId: 'scene-police-lobby',
    note: '同义词：搭档/脱掉实验服/日常便服（命中 draft 单集造型）',
  },

  // 3. Default fallback (no outfit/makeup specified)
  {
    id: 'def-1',
    category: 'default_fallback',
    shotText: '张三推开玻璃门走进大厅，眉头紧锁。',
    expectedMatchedLookIds: ['look-zs-default'],
    expectedNeedCreate: false,
    expectedSceneId: 'scene-police-lobby',
    note: '未指定服装妆造 → 回退张三默认造型',
  },
  {
    id: 'def-2',
    category: 'default_fallback',
    shotText: '李四推了推眼镜，递过来一份报告。',
    expectedMatchedLookIds: ['look-ls-default'],
    expectedNeedCreate: false,
    note: '未指定服装 → 回退李四默认造型',
  },
  {
    id: 'def-3',
    category: 'default_fallback',
    shotText: '特写：主角冷冷盯着桌上的警徽证件，沉默不语。',
    expectedMatchedLookIds: ['look-zs-default'],
    expectedNeedCreate: false,
    note: '别名主角且无服装描述 → 回退默认造型',
  },

  // 4. Missing combination -> should report needCreate = true
  {
    id: 'new-1',
    category: 'new_combo',
    shotText: '张三披着湿漉漉的黑色雨衣，脸上沾着泥点站在暴雨天台上。',
    expectedMatchedLookIds: [],
    expectedNeedCreate: true,
    expectedSceneId: 'scene-rooftop',
    note: '雨衣资产存在，但张三+雨衣+泥点造型不存在 → 需新建',
  },
  {
    id: 'new-2',
    category: 'new_combo',
    shotText: '张三穿正装西服，但左肩中弹西装被血染红，靠在墙角。',
    expectedMatchedLookIds: [],
    expectedNeedCreate: true,
    note: '已有西服造型无伤，这里要求西服+中弹流血 → 需新建',
  },
  {
    id: 'new-3',
    category: 'new_combo',
    shotText: '李四穿着黑色防雨风衣跑进警局大厅报信。',
    expectedMatchedLookIds: [],
    expectedNeedCreate: true,
    expectedSceneId: 'scene-police-lobby',
    note: '李四+雨衣组合不存在 → 需新建',
  },

  // 5. Multi-character & disambiguation
  {
    id: 'multi-1',
    category: 'multi_char',
    shotText: '张三右腿缠着绷带，和穿着白大褂的李四在警局大厅低声交谈。',
    expectedMatchedLookIds: ['look-zs-injured', 'look-ls-default'],
    expectedNeedCreate: false,
    expectedSceneId: 'scene-police-lobby',
    note: '双人同镜，分别精准命中各自造型',
  },
  {
    id: 'multi-2',
    category: 'multi_char',
    shotText: '天台夜景，穿黑色西装的张三与穿便服的李四并肩远眺。',
    expectedMatchedLookIds: ['look-zs-suit', 'look-ls-casual-draft'],
    expectedNeedCreate: false,
    expectedSceneId: 'scene-rooftop',
    note: '双人同镜且均非默认造型',
  },
  {
    id: 'multi-3',
    category: 'multi_char',
    shotText: '张三穿常服掩护李四撤离，但李四这次套着黑色雨衣。',
    expectedMatchedLookIds: ['look-zs-default'],
    expectedNeedCreate: true,
    note: '混合场景：一人命中已有造型，另一人需要新建造型',
  },
];

export function buildMatchPrompt(compactMetaText: string, shotText: string): { system: string; user: string } {
  const system = [
    '你是 AI 短剧分镜资产匹配助手。请根据给定的【全局资产与造型库】，分析【当前镜头描述】中出场的角色、造型和场景。',
    '规则：',
    '1. 只返回严格合法的 JSON 对象，不要包含 Markdown 代码块或多余文字。',
    '2. 如果镜头里某角色**未明确提到服装或特殊妆造**，优先命中该角色标记为「默认」的已有造型。',
    '3. 注意识别角色和服装的别名、口语化同义表达。',
    '4. 如果镜头要求某角色的新服装或新伤妆，而库里没有对应组合（即使有同角色的完好版本），必须把该新组合放进 `proposedNewLooks` 并设 `needCreate: true`，**不要**把不匹配的旧造型放进 `matchedLookIds`。',
    '5. 多人同镜时，在 `matchedLookIds` 中列出所有命中已有造型的角色造型 ID；如果部分人命中、部分人需要新建，两者可以同时存在。',
    'JSON 输出格式：',
    JSON.stringify({
      matchedLookIds: ['look-xxx'],
      sceneId: 'scene-xxx 或 null',
      needCreate: false,
      proposedNewLooks: [
        {
          role: '主角',
          key: '主角|服装|妆造',
          components: { base: 'char-xxx', outfit: 'outfit-xxx', makeup: '可选描述' },
          reason: '简短原因',
        },
      ],
      reason: '一句话说明匹配依据',
    }),
  ].join('\n');

  const user = `【全局资产与造型库】\n${compactMetaText}\n\n【当前镜头描述】\n${shotText}`;
  return { system, user };
}

export function scoreDecision(testCase: EvalCase, decision: LlmMatchDecision): {
  pass: boolean;
  looksMatch: boolean;
  createMatch: boolean;
  sceneMatch: boolean;
} {
  const expectedSet = new Set(testCase.expectedMatchedLookIds);
  const actualSet = new Set(decision.matchedLookIds ?? []);
  const looksMatch =
    expectedSet.size === actualSet.size && [...expectedSet].every(id => actualSet.has(id));
  const createMatch = Boolean(decision.needCreate) === testCase.expectedNeedCreate;
  const sceneMatch = testCase.expectedSceneId
    ? decision.sceneId === testCase.expectedSceneId
    : true;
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
  return JSON.parse(unfenced) as LlmMatchDecision;
}

function estimateTokens(text: string): number {
  // Rough mixed CJK/ASCII estimate: ~1.5 chars per token for Chinese-heavy meta.
  return Math.ceil(text.length / 1.5);
}

function parseArgs(argv: string[]) {
  const args = {
    live: false,
    dryRun: false,
    storeDir: '',
    model: process.env.EVAL_MODEL || 'deepseek-chat',
    baseUrl: process.env.OPENAI_COMPATIBLE_BASE_URL || (process.env.DEEPSEEK_API_KEY ? 'https://api.deepseek.com/v1' : ''),
    apiKey: process.env.OPENAI_COMPATIBLE_API_KEY || process.env.DEEPSEEK_API_KEY || '',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--live') args.live = true;
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--store-dir' && argv[i + 1]) args.storeDir = argv[++i];
    else if (a === '--model' && argv[i + 1]) args.model = argv[++i];
    else if (a === '--base-url' && argv[i + 1]) args.baseUrl = argv[++i];
  }
  if (!args.live) args.dryRun = true;
  return args;
}

async function callOpenAiCompatible(
  baseUrl: string,
  apiKey: string,
  model: string,
  system: string,
  user: string,
): Promise<{ decision: LlmMatchDecision; latencyMs: number; totalTokens?: number }> {
  const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const started = Date.now();
  const res = await fetch(url, {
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
    throw new Error(`LLM request failed (${res.status}): ${await res.text()}`);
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

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  let tempRoot: string | undefined;
  try {
    const userDataRoot = opts.storeDir || (tempRoot = await mkdtemp(path.join(os.tmpdir(), 'opentv-global-eval-')));
    const store = new GlobalAssetStore(userDataRoot);
    if (!opts.storeDir) {
      await seedSampleGlobalLibrary(store);
    }

    const compactMetaText = await store.formatCompactMetaText();
    console.log('=== Global Library Compact Meta (LLM Input) ===');
    console.log(compactMetaText);
    console.log(`\n[Meta Stats] chars=${compactMetaText.length}, estTokens≈${estimateTokens(compactMetaText)}`);
    console.log(`[Mode] ${opts.dryRun ? 'dry-run (gold self-check)' : `live (${opts.model} @ ${opts.baseUrl})`}\n`);

    if (!opts.dryRun && (!opts.baseUrl || !opts.apiKey)) {
      throw new Error('Live mode requires OPENAI_COMPATIBLE_BASE_URL + OPENAI_COMPATIBLE_API_KEY (or DEEPSEEK_API_KEY).');
    }

    const statsByCategory = new Map<EvalCategory, { passed: number; total: number }>();
    let totalPassed = 0;
    let totalLatency = 0;
    let totalTokens = 0;

    for (const tc of EVAL_CASES) {
      const { system, user } = buildMatchPrompt(compactMetaText, tc.shotText);
      let decision: LlmMatchDecision;
      let latencyMs = 0;
      let tokens = 0;

      if (opts.dryRun) {
        decision = {
          matchedLookIds: tc.expectedMatchedLookIds,
          sceneId: tc.expectedSceneId ?? null,
          needCreate: tc.expectedNeedCreate,
          reason: `dry-run gold (${tc.note})`,
        };
      } else {
        const out = await callOpenAiCompatible(opts.baseUrl, opts.apiKey, opts.model, system, user);
        decision = out.decision;
        latencyMs = out.latencyMs;
        tokens = out.totalTokens ?? 0;
        totalLatency += latencyMs;
        totalTokens += tokens;
      }

      const result = scoreDecision(tc, decision);
      if (result.pass) totalPassed++;
      const cat = statsByCategory.get(tc.category) ?? { passed: 0, total: 0 };
      cat.total++;
      if (result.pass) cat.passed++;
      statsByCategory.set(tc.category, cat);

      const badge = result.pass ? 'PASS' : 'FAIL';
      console.log(
        `[${badge}] ${tc.id} (${tc.category}) | looks=${result.looksMatch} create=${result.createMatch} scene=${result.sceneMatch}` +
        (opts.dryRun ? '' : ` | ${latencyMs}ms | ${tokens}tok`),
      );
      if (!result.pass) {
        console.log(`  expected: looks=${JSON.stringify(tc.expectedMatchedLookIds)} create=${tc.expectedNeedCreate} scene=${tc.expectedSceneId ?? '-'}`);
        console.log(`  actual:   looks=${JSON.stringify(decision.matchedLookIds)} create=${decision.needCreate} scene=${decision.sceneId ?? '-'}`);
      }
    }

    console.log('\n=== Summary ===');
    for (const [cat, s] of statsByCategory.entries()) {
      console.log(`- ${cat.padEnd(16)} ${s.passed}/${s.total} (${Math.round((s.passed / s.total) * 100)}%)`);
    }
    console.log(`- TOTAL            ${totalPassed}/${EVAL_CASES.length} (${Math.round((totalPassed / EVAL_CASES.length) * 100)}%)`);
    if (!opts.dryRun) {
      console.log(`- AVG LATENCY      ${Math.round(totalLatency / EVAL_CASES.length)} ms`);
      console.log(`- TOTAL TOKENS     ${totalTokens}`);
    }
  } finally {
    if (tempRoot) {
      await rm(tempRoot, { recursive: true, force: true });
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(err => {
    console.error(err);
    process.exitCode = 1;
  });
}
