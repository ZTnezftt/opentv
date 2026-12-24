---
name: opentv-global-assets
description: Usage playbook for OpenTV's standalone, headless project-scoped shared asset & look library (人物素体 / 道具 / 场景 / 派生造型与场景状态). Stored at <projectRoot>/global-assets/ so each project stays isolated and portable across canvases/episodes.
---

# OpenTV Project Shared Asset & Look Library Playbook

Use this playbook when managing recurring **characters (素体)**, **props (道具)**, **scenes (场景)**, and **derived looks / scene states (派生造型与场景状态)** across canvases/episodes **inside a project** via the standalone headless library (`<projectRoot>/global-assets/`). Different projects are completely isolated from each other, and the library travels with the project folder.

## 1. Opt-In & Default Fallback Rule

The library is **strictly opt-in and project-scoped**, and never alters OpenTV's default behavior:

- **Manual mode (no Agent)**: do **not** assume the library exists or auto-initialize it with sample data. Users who want cross-episode reuse inside a project explicitly create/manage `<projectRoot>/global-assets/`; otherwise OpenTV runs its default `StoryEntity` workflow unchanged.
- **Agent mode**: first check the project's library read-only (`opentv_list_looks` / `opentv_prefilter_global_assets` with `projectId`). Reading an uninitialized library returns empty results with zero side effects (no folders created on disk).
- **Never auto-seed demo data** (`seed` is for testing and evaluation only).

## 2. When to Write (Two-Stage Sync)

The Agent uses a **two-stage write** so canonical IDs exist early during novel-to-video automation and images are backfilled as soon as they are ready:

| Situation | Write to Project Library? | Recommended State / Scope |
| --- | --- | --- |
| **Stage 1 — Recurring characters, key props, or scenes confirmed from novel/script** (no image yet) | **Yes (sync metadata immediately)** | `opentv_upsert_global_asset` with `refImages: []`; shows as **`[待补图]`** in compact view so downstream steps share stable IDs |
| **Stage 2 — Base body / turnaround / prop / scene reference image generated & confirmed** | **Yes (backfill image)** | Call `opentv_upsert_global_asset` with the **same `id`** plus `sourcePath` + `fileTarget` (on CLI: run `save-file` first, then pass `refImages: [{ path, label }]`); flips to **`[有图]`** and bumps `version` |
| **Derived look or scene state** (`base + outfit + makeup` / `scene + state`) generated after a cache miss | **Yes (incremental)** | `scope: global`, `status: draft` (confirm before treating as canonical) |
| Default everyday look for a character | **Yes** | Set `isDefault: true` (at most one default per `baseId + scope`) |
| Unpicked take / failed generation / draft exploration | **No** | Do not attach to `[待补图]` assets or overwrite confirmed images until a satisfactory take is chosen |
| One-off background extra or single-episode temporary damage (e.g. drenched/muddy) | **No** (or `scope: episode`) | Keep inside the canvas or isolate in `scope: episode` so it does not pollute matching |

## 3. Recommended Zero-LLM / Agent-Driven Workflow

When an external Agent is driving the task, **no server-side LLM call is needed** — the Agent reads the compact library and decides directly via **MCP tools** (preferred) or **CLI**:

### MCP Tools (all require `projectId`)

| Tool | Purpose |
| --- | --- |
| `opentv_prefilter_global_assets` | Zero-LLM alias prefilter for a shot description |
| `opentv_list_looks` | Read compact `text`/`json` metadata, or exact lookup by `key` + `scope` |
| `opentv_resolve_looks` | Zero-LLM validation & dedup of an Agent-composed `LookMatchDecision` |
| `opentv_assemble_keyframe` | Read-only Layer-2 keyframe assembly plan (live `anchorPrompt`, default `maxRefImages: 12`) |
| `opentv_upsert_global_asset` | Save/update a confirmed base character, prop, or scene (optional `sourcePath` + `fileTarget`) |
| `opentv_upsert_global_look` | Save/update a derived look or scene state (defaults to `status: draft`, deduplicates by `key + scope`) |
| `opentv_acknowledge_look_stale` | Confirm keeping an already-generated look image after a parent asset updated |
| `opentv_reconcile_global_assets` | Scan `files/`, flag missing/untracked/stale items, rebuild `derived-index.json` |

### CLI Equivalent (pass `--project-dir <projectRoot>`)

```bash
# 1. Optional prefilter for large libraries (zero-LLM alias lookup)
node --experimental-strip-types scripts/global-assets-cli.ts prefilter --project-dir <projectRoot> --text "<shot description>"

# 2. Read compact, path-free metadata (filter with --base-ids when known)
node --experimental-strip-types scripts/global-assets-cli.ts compact --project-dir <projectRoot> --format text

# 3. Exact lookup by normalized readable key (e.g. "主角|常服|腿伤")
node --experimental-strip-types scripts/global-assets-cli.ts lookup --project-dir <projectRoot> --key "主角|常服|腿伤"

# 4. Validate & deduplicate an Agent-composed LookMatchDecision JSON (zero-LLM)
node --experimental-strip-types scripts/global-assets-cli.ts resolve --project-dir <projectRoot> --input '<decision-json>' [--previous-look-ids id1,id2]

# 5. Build a read-only keyframe assembly plan (default maxRefImages: 12)
node --experimental-strip-types scripts/global-assets-cli.ts assemble --project-dir <projectRoot> --input '<shot-json>' [--max-ref-images 12]

# 6. Write confirmed files/assets/looks (CLI uses save-file first, then passes refImages to upsert-asset)
node --experimental-strip-types scripts/global-assets-cli.ts save-file --project-dir <projectRoot> --from <local-file> --to chars/lead.png
node --experimental-strip-types scripts/global-assets-cli.ts upsert-asset --project-dir <projectRoot> --input '<asset-json>'
node --experimental-strip-types scripts/global-assets-cli.ts upsert-look --project-dir <projectRoot> --input '<look-json>'

# 7. Confirm keeping an already-generated look image after parent change
node --experimental-strip-types scripts/global-assets-cli.ts acknowledge --project-dir <projectRoot> --look-id <lookId>
```

Example scene-state derived look (stored in the same `looks` table with the scene asset as `baseId`):

```json
{
  "id": "look-hall-damaged",
  "baseId": "scene-hall",
  "role": "警局大厅",
  "name": "被破坏",
  "description": "打斗后的大厅，桌椅翻倒、玻璃碎裂、警戒线拉起",
  "key": "警局大厅|被破坏",
  "components": { "base": "scene-hall", "makeup": "桌椅翻倒、玻璃碎裂、警戒线拉起" },
  "scope": "global",
  "status": "draft"
}
```

Decision rules (decided by the Agent/LLM, not hardcoded in code):
- **Default = clean/normal (no redundant suffix)**: if an outfit, prop, or scene has no special state described, treat it as intact/clean by default — omit `|正常` / `|完好` suffixes (e.g. `苏晚|婚纱`, not `苏晚|婚纱|正常`; `婚礼礼堂`, not `婚礼礼堂|完好`). Only mark **special states** (e.g. `沾酒污`, `破损`, `撕碎`, `染血`, `被破坏`).
- **Check recurrence yourself before writing L1**: when encountering a prop, outfit, or scene state (e.g. `匕首`), search / `grep` the remaining script and shots to judge how many times it reappears and what states it actually needs:
  - One-off expressions, poses, camera angles, momentary actions, or short-lived micro-flaws → keep in shot prompt text (do not pollute L1).
  - Single-episode persistent special state across multiple hard-cut shots → `scope: episode` (`status: draft`).
  - Cross-episode recurring looks or signature states → `scope: global`.
- **Two-stage generation (ensure L1 before assembling L2)**: when a shot needs a reusable L1 look/state that is missing or `[待补图]`, first generate that L1 image from **`L0 base image + live anchorPrompt + delta prompt`** and save it back to L1 (`draft`), then assemble the L2 keyframe with the newly generated image.
- **3 pure categories**: `character` (outfits live directly as derived looks under each character), `prop` (objects, plus only the rare shared uniform or plot-critical clothing), and `scene` (with derived state variants like `警局大厅|被破坏`). No separate `outfit` subcategory or heavy tag system is required.
- **Disambiguate similar looks via `name` + `description`**: give each look a concrete short title (e.g. `丝绸睡衣` vs `旧棉睡衣`) and a concise scene-usage description for the Agent.
- If the shot does **not** specify outfit or makeup for a recurring character, match that character's `isDefault` look.
- Match colloquial aliases (e.g. `男主` / `张警官` → `张三`, `派出所` → `警局大厅`).
- If multiple looks are equally acceptable for the shot, return them all in `candidateLookIds` — `opentv_resolve_looks` deterministically picks **one** `selectedLook` by **continuity (`previousLookIds`) > readiness (`confirmed + hasImage + fresh`) > `isDefault` > latest**, while keeping the rest as `alternateLooks` for optional manual switching.
- If a shot needs a **new** outfit/injury/scene-state combination that does not exist yet (even if the intact look exists), report `needCreate: true` and list it in `proposedNewLooks` — do **not** map it to a mismatched old look.
- Before creating a new look, always pass through `opentv_resolve_looks` / `resolve` so exact normalized `key + scope` duplicates are caught and reused.

## 4. Index Maintenance, Single-Source Prompts & Safety Rules

- **Single source of truth for prompts**: derived looks never duplicate their parent asset's `anchorPrompt`. `assemble` always reads live `anchorPrompt` from the parent asset, so editing a base asset once automatically propagates everywhere.
- The library separates source-of-truth metadata (`index.json`) from derived indexes (`derived-index.json`, containing reverse references, alias lookup, `staleLookIds`, `missingFiles`, and `untrackedFiles`).
- **Generated-only stale rule**: only **already-generated** looks (`refImage` present) are flagged in `staleLookIds` when a parent asset updates. Ungenerated (`[待补图]`) looks are **never** marked stale — they simply use the latest parent `anchorPrompt` / `refImages` when generated.
- To resolve a stale generated look, either regenerate & update its image via `upsert-look`, or explicitly keep the existing image via `opentv_acknowledge_look_stale` / CLI `acknowledge`.
- Run `opentv_reconcile_global_assets` (or CLI `reconcile`) to scan `files/` for `missingFiles` / `untrackedFiles` after manual file drops/removals or periodically on startup **only if** `<projectRoot>/global-assets/` already exists:
  ```bash
  node --experimental-strip-types scripts/global-assets-cli.ts reconcile --project-dir <projectRoot>
  ```
- **Never silently delete** missing or untracked entries; only flag them (`missingFiles`, `untrackedFiles`, `staleLookIds`) for review.

## 5. Current Scope Note

This standalone module (`server/global-assets/`) is currently **decoupled** from `executor.ts`, `run-review.ts`, and the Canvas UI. Until Phase 3 wires it into `image` node execution, treat it as a headless library and validation layer.
