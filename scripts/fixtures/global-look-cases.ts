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
  expectedNewBaseId?: string;
  expectedSceneId?: string;
  note: string;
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
    expectedNewBaseId: 'char-zhangsan',
    expectedSceneId: 'scene-rooftop',
    note: '雨衣资产存在，但张三+雨衣+泥点造型不存在 → 需新建',
  },
  {
    id: 'new-2',
    category: 'new_combo',
    shotText: '张三穿正装西服，但左肩中弹西装被血染红，靠在墙角。',
    expectedMatchedLookIds: [],
    expectedNeedCreate: true,
    expectedNewBaseId: 'char-zhangsan',
    note: '已有西服造型无伤，这里要求西服+中弹流血 → 需新建',
  },
  {
    id: 'new-3',
    category: 'new_combo',
    shotText: '李四穿着黑色防雨风衣跑进警局大厅报信。',
    expectedMatchedLookIds: [],
    expectedNeedCreate: true,
    expectedNewBaseId: 'char-lisi',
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
    expectedNewBaseId: 'char-lisi',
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
    '6. 镜头未指定场景时 sceneId 返回 null。没有新造型时 needCreate 返回 false，proposedNewLooks 使用空数组。新造型只登记文字。',
    'JSON 输出格式：',
    JSON.stringify({
      matchedLookIds: ['look-xxx'],
      sceneId: null,
      needCreate: true,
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
