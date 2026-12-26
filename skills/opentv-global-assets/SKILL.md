---
name: opentv-global-assets
description: Usage playbook for OpenTV's standalone, headless project-scoped shared asset & look library (人物素体 / 道具 / 场景 / 派生造型与场景状态). Stored at <projectRoot>/global-assets/ so each project stays isolated and portable across canvases/episodes.
---

# OpenTV Project Shared Asset & Look Library Playbook

Use this playbook when managing recurring **characters (素体)**, **props (道具)**, **scenes (场景)**, and **derived looks / scene states (派生造型与场景状态)** across canvases/episodes **inside a project** via the standalone headless library (`<projectRoot>/global-assets/`). Different projects are completely isolated from each other, and the library travels with the project folder.

## 1. Project scope

Read the current project's records with `opentv_list_looks` and its `projectId`. Use `opentv_prefilter_global_assets` for candidate retrieval in an existing library. Prefiltering can build a derived index. Never seed a real project with the sample catalog. Check the returned `assetSystemVersion`. Keep version 1 projects on the legacy workflow. In version 2 use only project library IDs for automatic cast selection. Native Director selects them in its usual shot breakdown. Agent-built shots must bind them explicitly. A canvas lock can supply style and palette only. Manually wired images and user-written text remain effective, so check them for unintended outfit conflicts.

## 2. Text first, optional images

- Register recurring characters, props and scenes with `opentv_upsert_global_asset`. Use `opentv_upsert_global_look` for reusable outfits and states. Initially save text and IDs only. A record marked `[待补图]` is usable as text.
- Only upload or generate asset images at the user's explicit request. Permission to generate a shot does not authorize extra asset generation. Attach only the user's selected result.
- When attaching an image, use the existing ID, a unique file target and the latest metadata. Omit unchanged optional fields. An explicit empty description clears the text.
- Keep momentary actions and visual changes in the shot prompt. Save reusable states as project-wide text records. Explicitly select the state for each relevant shot, including flashbacks.
- Check the intended record before reusing a key. Use distinct keys for distinct designs, even when their display names match. Preserve existing IDs and legacy scopes.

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
| `opentv_upsert_global_look` | Save/update a derived look or scene state (defaults to draft, update by ID only) |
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
- A missing combination calls for a text proposal. Never generate a reference image just because a match is missing.
- For a reusable state, choose the relevant approved image and add the state's visual details to the shot prompt. For example, reuse the clean dress image and describe mud on the left cheek. Omit the mud when the character washes.
- **3 pure categories**: `character` (outfits live directly as derived looks under each character), `prop` (objects, plus only the rare shared uniform or plot-critical clothing), and `scene` (with derived state variants like `警局大厅|被破坏`). No separate `outfit` subcategory or heavy tag system is required.
- **Disambiguate similar looks via `name` + `description`**: give each look a concrete short title (e.g. `丝绸睡衣` vs `旧棉睡衣`) and a concise scene-usage description for the Agent.
- If the shot does **not** specify outfit or makeup for a recurring character, match that character's `isDefault` look.
- Match colloquial aliases (e.g. `男主` / `张警官` → `张三`, `派出所` → `警局大厅`).
- If multiple looks are equally acceptable for the shot, return them all in `candidateLookIds` — `opentv_resolve_looks` deterministically picks **one** `selectedLook` by **continuity (`previousLookIds`) > readiness (`confirmed + hasImage + fresh`) > `isDefault` > latest**, while keeping the rest as `alternateLooks` for optional manual switching.
- If a shot needs a **new** outfit/injury/scene-state combination that does not exist yet (even if the intact look exists), report `needCreate: true` and list it in `proposedNewLooks` — do **not** map it to a mismatched old look.
- Look up all matches across the project. Select by ID and design. Same-key candidates can be different outfits. Omit scope for new entries. Legacy episode tags are metadata.

## 4. Index Maintenance, Single-Source Prompts & Safety Rules

- **Single source of truth for prompts**: derived looks never duplicate their parent asset's `anchorPrompt`. `assemble` always reads live `anchorPrompt` from the parent asset, so editing a base asset once automatically propagates everywhere.
- The library separates source-of-truth metadata (`index.json`) from derived indexes (`derived-index.json`, containing reverse references, alias lookup, `staleLookIds`, `missingFiles`, and `untrackedFiles`).
- **Generated-only stale rule**: only **already-generated** looks (`refImage` present) are flagged in `staleLookIds` when a parent asset updates. Ungenerated (`[待补图]`) looks are **never** marked stale — they simply use the latest parent `anchorPrompt` / `refImages` when generated.
- To resolve a stale generated look, ask the user whether to regenerate and update its image via `upsert-look` or explicitly keep the existing image via `opentv_acknowledge_look_stale` / CLI `acknowledge`.
- Run `opentv_reconcile_global_assets` (or CLI `reconcile`) to scan `files/` for `missingFiles` / `untrackedFiles` after manual file drops/removals or periodically on startup **only if** `<projectRoot>/global-assets/` already exists:
  ```bash
  node --experimental-strip-types scripts/global-assets-cli.ts reconcile --project-dir <projectRoot>
  ```
- **Never silently delete** missing or untracked entries; only flag them (`missingFiles`, `untrackedFiles`, `staleLookIds`) for review.

## 5. Check the actual execution inputs

Use opentv_assemble_keyframe before building. Bind the exact same data.globalAssetSlots on the shot node. An unillustrated look uses the available character and uniform references plus description and makeup. A selected look image replaces those parent images. No asset image is generated during shot execution. Preview the labels, counts, capacity and missing IDs. The executor numbers the final images. Do not hardcode image numbers. Keep the original Director's wiring intact.

- Single shot: `[{"slot":"lead","lookId":"lin-white"}]`. Set prompt to “Lin turns left, a blood stain on the left hem.” Reuse the white look with a clean prompt for the flashback.
- Group: `[{"slot":"lead","lookId":"lin-white"},{"slot":"supporting","lookId":"xia-black"},{"slot":"extra","inlineText":"A distant porter"}]`. Name the owner of each temporary change in the main prompt. Never mix inlineText and a binding in one slot.
- On an invalid ID, repair the binding. If an image has disappeared, show affected shots, remaining references and the consistency risk. Offer replacement, cancel or continue for this run. Only after explicit confirmation pass the returned confirmedMissingImages map to the same run tool. Never save it as a node setting or reuse it for a later task.
- For explicitly requested look production, set up a separate image node with character and optional uniform assetId slots and the complete outfit description plus makeup as its prompt. Attach the selected image to the original look ID. Either a shared uniform or a dedicated signature outfit can be a prop.

## Identity and wardrobe

Check identityPrompt after extraction. Keep stable facial features, proportions and identifying marks in anchorPrompt. Put the initial outfit, styling, changing hair and accessories in a separate text look. Never copy an unreviewed visualPrompt into the identity. On explicit request only, make a neutral front/side/back standing reference with a plain background, no accessories, solid shorts for adult men and a solid bandeau and shorts for adult women. Use age-appropriate ordinary clothing otherwise. Save the selected image without copying these production instructions back into anchorPrompt.

## Agent-directed shots

Use the original Director's scene, camera, dialogue, durationSec, visualPrompt and motionPrompt conventions. Choose shot count from the story. Build independent shots with opentv_batch_build_workflow. Keep the image → first_frame video edge. Do not automatically wire a whole script or a Director summary into each image. Share text nodes only for stable information needed in every connected shot. Leave native Director and manually shared text connections intact.

Write each node's prompt in one language with the current instruction first and optional context second. Remove future events and conflicting wardrobe or action. For a flashback explicitly reselect the earlier look.

- Image prompt (visualPrompt), bound to Lin's white look and the courtyard: “Current frame — Lin stands left in a clean white dress. Xia stands right, reaching toward her. Eye-level medium shot in afternoon light. Background — The two friends have been apart for years.”
- Video prompt (motionPrompt): “Action — Starting from the supplied frame, Lin hesitates, then touches Xia's hand. Slowly push in. Background — She is afraid her friend will leave.”
- For the following injury shot put “Blood stains the left hem of Lin's dress” in that image prompt only. Keep the same white look. In the later ballroom shot explicitly select the black look. Never put an entire sequence into secondary context.
