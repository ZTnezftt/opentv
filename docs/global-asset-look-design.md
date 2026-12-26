# 项目级共享资产与造型库（Global Assets & Looks）设计方案

本文档总结了 OpenTV `feat/global-assets` 分支已落地的**项目级共享资产与造型库**完整设计、核心原则、目录与接口契约、阶段三执行闭环及验证结果。

---

## 1. 背景与目标

在 AI 漫剧与竖屏短剧（如红果 1 集 60s、每 2–3s 硬切换机位）生产中，角色、道具、场景往往跨多镜、跨多集反复出现。仅靠画布内的单节点提示词或「上一镜尾帧接首帧」（`local:previous-frame`）难以维持跨机位硬切时的一致性。

本方案的目标是提供一套**独立、无头（Headless）、Agent 优先、严格 Opt-In** 的项目级共享资产与造型库：

- **项目隔离、随包移植**：每个项目独立存储在 `<projectRoot>/global-assets/`，随项目导出/导入归档完整迁移。
- **零侵入默认流程**：未初始化 `<projectRoot>/global-assets/index.json` 的项目完全走 OpenTV 原生流程，零副作用、零额外开销。
- **替代旧的全局角色预设**：原 `server/projects/entities.ts` 自动写入机器级 `.user-materials.json` 的逻辑已替换为同步到项目级 `GlobalAssetStore`。

---

## 2. 核心设计原则

1. **三大纯分类**
   - 顶层仅保留 `character`（角色素体）、`prop`（道具）、`scene`（场景）。
   - 不再单独设置 `outfit` 顶级分类：常规服装直接作为角色下的派生造型（`GlobalLook`）；仅少数跨角色共享制服或剧情关键衣物可作为 `prop`（`subKind: 'uniform'`）存储。

2. **单一提示词真相源（一处修改，到处同步）**
   - 锚点提示词 `anchorPrompt` **只存放在 L0 `GlobalAsset`** 上。
   - L1 `GlobalLook` **不复制**父级 `anchorPrompt`，仅保存引用关系（`baseId`、`components.base`、`components.outfit`）和自身增量描述（`components.makeup`、`description`）。
   - 分镜首帧装配（`assemble`）每次都实时读取父级最新 `anchorPrompt`。

3. **默认态无后缀，特殊状态才显式标记**
   - 衣服、道具、场景在未说明特殊状态时，默认即为干净/完整/正常态，**不加 `|正常` / `|完好` 后缀**（例如写 `沈知意|素白襦裙`，不写 `沈知意|素白襦裙|正常`）。
   - 仅当存在偏离默认态的特殊视觉变化（如 `染血`、`碎裂`、`沾酒污`、`被破坏`）时才显式标记。

4. **无代码语义硬约束，判断交给 Agent / LLM**
   - 代码层**不使用**正则表达式或写死镜数阈值去拦截语义。
   - 由外部 Agent / LLM 自己 `grep` 后续剧本与分镜，判断某个道具/衣服/场景状态在后文出现多少次、是否需要持久化，再自主决定：
     - 偶发/表情/瞬间变化 → 直接写进分镜提示词；
     - 单集持续多镜特殊状态 → `scope: 'episode'`（`status: 'draft'`）；
     - 跨集复用核心造型/状态 → `scope: 'global'`。

5. **仅「已生图」资产标 `stale` + 逐层确认不雪崩**
   - **未生图（`!look.refImage` / `[待补图]`）**：父级变化时**永不**进入 `staleLookIds`，未来生图时自然读取最新父级 `anchorPrompt` 与参考图。
   - **已生图（`look.refImage` 存在 / `[有图]`）**：父级 `version` 递增时进入 `staleLookIds`，由人/Agent 二选一：
     - **重绘**：重新生图并更新 `refImage` 与 `parentVersions`；
     - **沿用旧图（`acknowledge`）**：同步 `parentVersions` 至最新，`refImage` 和 `look.version` 不变，**不会**触发下游 L2/L3 雪崩。
   - L2 首帧与 L3 视频同理：只记录版本号快照（`globalAssetSnapshot` / `sourceKeyframeTakeId`），不复制提示词。

6. **参考图高上限与优先级降级**
   - `DEFAULT_MAX_REF_IMAGES = 12`（MCP `opentv_assemble_keyframe` 最高支持 `64`）。
   - 装配优先级：`lead > scene > supporting > prop > extra`。
   - 未生图（`no_image`）、超出上限（`truncated_by_limit`）、路人（`inline`）自动降级为 `textOnlyItems`。

7. **两阶段写入（Stage 1 → Stage 2）**
   - **Stage 1**：小说/剧本确认核心资产时立即写入元数据（`refImages: []`，显示 `[待补图]`），让下游共享稳定 ID。
   - **Stage 2**：参考图生成并确认后，以相同 `id` 回填图片（省略 `anchorPrompt` 时自动保留原提示词），状态翻为 `[有图]`。

---

## 3. 存储结构与模块划分

项目内存储路径：

```text
<projectRoot>/global-assets/
├── index.json           # 真相源：assets[] + looks[]
├── derived-index.json   # 派生索引：looksByBase / looksByOutfit / aliasToAssetIds / staleLookIds / missingFiles / untrackedFiles
└── files/               # 资产与造型参考图文件（路径穿越校验保护）
```

代码模块：

| 路径 | 职责 |
| --- | --- |
| `server/global-assets/types.ts` | 核心类型（`GlobalAsset`、`GlobalLook`、`PropSubKind`、`GlobalAssetDerivedIndex` 等） |
| `server/global-assets/store.ts` | `GlobalAssetStore`（文件锁、原子写、惰性空读、归一化去重、`acknowledgeLookStale`、`reconcileAndRebuildIndex`、`findCandidateAssets`） |
| `server/global-assets/agent.ts` | `resolveAgentDecision`（含 `candidateLookIds` 确定性单选）、`buildKeyframeAssemblyPlan`、`ensureLookImageWithDedup`（同步占位并发去重）、`captureKeyframeSourceSnapshot`、`checkKeyframeAndVideoStale` |
| `server/global-assets/executor-bridge.ts` | 阶段三桥接：Step-1 `ensureLook`、Step-2 实时装配并拷贝命中图到 `<projectRoot>/assets/images/`、记录版本快照、提取上游 `keyframeTakeId` |
| `server/global-assets/routes.ts` | 项目级 HTTP API 与画布原生 `stale` 徽标同步 |
| `shared/global-assets.ts` | `CanvasNodeData` 模块扩展（`globalAssetSlots` / `globalAssetSnapshot` / `sourceKeyframeTakeId`） |
| `server/mcp/global-assets-tools.ts` | 8 个 MCP 工具与 `opentv://skills/global-assets` 资源 |
| `scripts/global-assets-cli.ts` | 无头 CLI 入口（零服务端 LLM 调用） |
| `skills/opentv-global-assets/SKILL.md` | Agent 使用手册 |
| `web/src/components/library/GlobalAssetsView.tsx` | Web 项目资产库页面（`/projects/:projectId/library`） |

---

## 4. 全链路执行流（L0 → L1 → L2 → L3）

```text
L0 基础资产（index.json：character / prop / scene）
   │  唯一存放可编辑 anchorPrompt 与素体/基准参考图
   ▼
L1 派生造型 / 场景状态（looks 表，按归一化 key + scope 去重）
   │  • 命中且 [有图] → 直接复用
   │  • 未命中或 [待补图] → Step-1 ensureLookImageWithDedup（并发仅生 1 次，默认 status: draft）
   │  • 未生图不标 stale；已生图在父级变更时标 stale，支持 acknowledge 沿用
   ▼
L2 分镜首帧（executor.ts image 节点，opt-in）
   │  • Step-2 buildKeyframeAssemblyPlan（默认 maxRefImages = 12）
   │  • 命中图拷贝至 <projectRoot>/assets/images/（规范 AssetRef）
   │  • 出图后记录 globalAssetSnapshot: { assetVersions, lookVersions, keyframeTakeId }
   ▼
L3 分镜视频（executor.ts video 节点）
   └─ 出片后记录 sourceKeyframeTakeId（仅上游首帧真的换 take 才视为过期）
```

> 关于漫剧衔接：`local:previous-frame`（尾帧抽帧接首帧）与 `video-extend` 作为 OpenTV 原生能力保留，适合极少数连续动作镜头；绝大多数硬切换机位分镜仍以 **L0/L1 → L2 新首帧**为主干。

---

## 5. 接口清单

### HTTP API（`/api/projects/:id/global-assets`）

- `GET /`：读取 `assets`、`looks`、`derived`
- `GET /usage`：扫描画布中真实 L2/L3 节点引用及过期统计
- `POST /assets` / `DELETE /assets/:assetId`：增改删 L0 资产（保存后同步受影响已出图 L2 节点的原生 `stale` 标记）
- `POST /assets/:assetId/image`：上传参考图（支持 `multipart/form-data` 与 JSON base64，保留 `anchorPrompt`）
- `GET /file?path=...`：安全读取 `files/` 下图片
- `POST /looks` / `DELETE /looks/:lookId`：增改删 L1 造型/状态
- `POST /looks/:lookId/acknowledge`：确认沿用已生图旧造型，清除 `stale`（不引发 L2/L3 雪崩）
- `POST /reconcile`：扫描 `files/` 孤儿/缺失文件并重建 `derived-index.json`

### MCP 工具（均需 `projectId`）

- `opentv_list_looks`
- `opentv_prefilter_global_assets`
- `opentv_resolve_looks`
- `opentv_assemble_keyframe`
- `opentv_upsert_global_asset`
- `opentv_upsert_global_look`
- `opentv_acknowledge_look_stale`
- `opentv_reconcile_global_assets`

### CLI（`scripts/global-assets-cli.ts`）

支持 `compact`、`prefilter`、`lookup`、`resolve`（支持 `--previous-look-ids`）、`assemble`（默认 `--max-ref-images 12`）、`acknowledge`、`save-file`、`upsert-asset`、`upsert-look`、`reconcile`、`seed`。

---

## 6. 跨端联动与归档

- **Web 资产库 → 画布跳转**：详情抽屉「画布引用（L2/L3）」支持点击跳转并选中对应画布节点。
- **原生画布徽标**：上游资产/造型更新后，直接复用 OpenTV 原生 `NodeFrame` 的 `stale` 徽标（`staleReason: '上游全局资产已更新'`）。
- **跑前检查汇总**：`server/workflows/run-review.ts` 在项目启用全局库时收集非阻断的 `globalAssetStaleNodeIds`。
- **归档移植**：`server/projects/archive.ts` 导出/导入时通过 `addDirectoryToZip` 流式打包并安全解压 `global-assets/`。

---

## 7. 候选造型单选优先级（`pickBestLookCandidate`）

当同一分镜有多个候选造型（`candidateLookIds`）都合理时，系统按以下确定性顺序选出 1 个 `selectedLook`，其余保留在 `alternateLooks`：

1. **连续性**：优先沿用 `previousLookIds`；
2. **就绪度**：`confirmed + 有图 + fresh` > `有图 + fresh` > `有图` > `无图`；
3. **默认标记**：`isDefault === true`；
4. **更新时间**：最新的 `updatedAt`。

---

## 8. 当前验证与边界

- `node --experimental-strip-types --test tests/global-assets.test.ts`：**14 / 14 通过**。
- `npm run mcp:check -- --transport stdio`：**`ok: true`，`toolCount: 57`**。
- `npm run typecheck:web && npm run build`：**通过**。
- **端到端实测（《碎玉诏：假千金的绝杀局》，`proj-5c371b40`）**：完整跑通惰性空库、两阶段补图保提示词、并发 `ensureLook` 去重（2 镜并发缺 2 状态仅生图 2 次）、仅已生图 `stale` + HTTP `/acknowledge` 非雪崩、实时 HTTP `/usage`、项目 zip 导出导入恢复（耗时 `582ms`）。
- **已知边界**：尚未接入真实生图/视频 API Key 做成图效果验证；多参考图下的最终锁脸/锁状态表现取决于所选模型本身能力。

### 造型匹配评估

默认运行 `node scripts/eval-global-looks.ts --dry-run`。它对 15 段镜头文字执行本地别名检索，列出候选人物、场景、道具及人物名下的造型。一个角色可以返回多套候选，检索结果不能说明模型选中了哪一套。此模式不调用模型，不报告准确率。

已有 Agent 的独立回答时，使用 `node scripts/eval-global-looks.ts --predictions answers.json` 离线评分。输入是以案例 ID 为键的 JSON 对象。以下片段仅展示一条回答的格式，实际文件需要覆盖 [全部案例](../scripts/fixtures/global-look-cases.ts)。收集回答时只给 Agent 资产库摘要和镜头原文，保留预期答案用于事后评分。

```json
{
  "exact-1": {
    "matchedLookIds": ["look-zs-default"],
    "sceneId": "scene-police-lobby",
    "needCreate": false,
    "proposedNewLooks": []
  }
}
```

评分检查已有造型 ID、场景、是否提出新组合、提议对应的人物和资产引用有效性。未指定场景时使用 `null`。新造型提议须包含 `role`、`key` 和 `components.base`，只登记文字意图。分数不衡量造型文案的美术质量。缺失或多出的案例、格式不合法的回答都会报错。

`--store-dir` 接收项目根目录，脚本把索引复制到临时目录再检索，避免回写项目。评分时需要与样例标注相匹配的资产 ID。只有显式指定 `--live` 才会向模型服务发送资产摘要和镜头文字，三个模式互斥。
