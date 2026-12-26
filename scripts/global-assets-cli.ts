import { readFile } from 'node:fs/promises';
import {
  buildKeyframeAssemblyPlan,
  DEFAULT_MAX_REF_IMAGES,
  resolveAgentDecision,
  type KeyframeSlotInput,
  type LookMatchDecision,
} from '../server/global-assets/agent.ts';
import { seedSampleGlobalLibrary } from '../server/global-assets/seed.ts';
import { GlobalAssetStore, normalizeLookKey } from '../server/global-assets/store.ts';

function parseFlag(argv: string[], name: string): string | undefined {
  const idx = argv.indexOf(name);
  return idx >= 0 ? argv[idx + 1] : undefined;
}

async function readJsonArg(rawOrPath: string): Promise<unknown> {
  if (rawOrPath.trim().startsWith('{')) {
    return JSON.parse(rawOrPath);
  }
  const text = await readFile(rawOrPath, 'utf8');
  return JSON.parse(text);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const projectRoot = parseFlag(argv, '--project-dir') || parseFlag(argv, '--store-dir');
  if (cmd && cmd !== '--help' && cmd !== '-h' && !projectRoot) {
    throw new Error('Missing --project-dir <projectRoot>. The asset library is project-scoped (stored at <projectRoot>/global-assets/).');
  }
  const store = new GlobalAssetStore(projectRoot || process.cwd());

  switch (cmd) {
    case 'seed': {
      await seedSampleGlobalLibrary(store);
      console.log(JSON.stringify({ ok: true, rootDir: store.rootDir }));
      return;
    }
    case 'compact': {
      const format = parseFlag(argv, '--format') || 'text';
      const baseIdsRaw = parseFlag(argv, '--base-ids');
      const baseIds = baseIdsRaw ? baseIdsRaw.split(',').map(s => s.trim()).filter(Boolean) : undefined;
      if (format === 'json') {
        console.log(JSON.stringify(await store.exportCompactMeta({ baseIds }), null, 2));
      } else {
        console.log(await store.formatCompactMetaText({ baseIds }));
      }
      return;
    }
    case 'lookup': {
      const key = parseFlag(argv, '--key');
      const scope = parseFlag(argv, '--scope') as 'global' | 'episode' | undefined;
      if (!key) throw new Error('Usage: lookup --key "lead|casual" [--scope global|episode]');
      const matches = (await store.listLooks({ scope })).filter(l => l.key === normalizeLookKey(key));
      console.log(JSON.stringify({ ok: true, matches, hit: matches.length === 1 ? matches[0] : null }, null, 2));
      return;
    }
    case 'resolve': {
      const input = parseFlag(argv, '--input');
      if (!input) throw new Error('Usage: resolve --input <json-string-or-file> [--previous-look-ids id1,id2]');
      const decision = (await readJsonArg(input)) as LookMatchDecision;
      const prevRaw = parseFlag(argv, '--previous-look-ids');
      const previousLookIds = prevRaw ? prevRaw.split(',').map(s => s.trim()).filter(Boolean) : undefined;
      const resolved = await resolveAgentDecision(
        store,
        decision,
        previousLookIds ? { previousLookIds } : undefined,
      );
      console.log(JSON.stringify(resolved, null, 2));
      if (!resolved.ok) process.exitCode = 1;
      return;
    }
    case 'reconcile': {
      const report = await store.reconcileAndRebuildIndex();
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    case 'prefilter': {
      const text = parseFlag(argv, '--text');
      if (!text) throw new Error('Usage: prefilter --text "<shot description>"');
      const candidates = await store.findCandidateAssets(text);
      console.log(JSON.stringify({ ok: true, ...candidates }, null, 2));
      return;
    }
    case 'save-file': {
      const fromPath = parseFlag(argv, '--from');
      const targetPath = parseFlag(argv, '--to');
      if (!fromPath || !targetPath) {
        throw new Error('Usage: save-file --from <local-file> --to <relative-path-under-files>');
      }
      const data = await readFile(fromPath);
      const saved = await store.saveFile(targetPath, data);
      console.log(JSON.stringify({ ok: true, path: saved }, null, 2));
      return;
    }
    case 'upsert-asset': {
      const input = parseFlag(argv, '--input');
      if (!input) throw new Error('Usage: upsert-asset --input <json-string-or-file>');
      const payload = (await readJsonArg(input)) as Parameters<GlobalAssetStore['upsertAsset']>[0];
      const asset = await store.upsertAsset(payload);
      console.log(JSON.stringify({ ok: true, asset }, null, 2));
      return;
    }
    case 'assemble': {
      const input = parseFlag(argv, '--input');
      if (!input) throw new Error('Usage: assemble --input <json-string-or-file> [--max-ref-images 12] [--style-prompt "..."]');
      const payload = (await readJsonArg(input)) as {
        shotPrompt?: string;
        slots?: KeyframeSlotInput[];
        maxRefImages?: number;
        stylePrompt?: string;
      };
      const maxFlag = parseFlag(argv, '--max-ref-images');
      const maxRefImages = maxFlag ? Number(maxFlag) : (payload.maxRefImages ?? DEFAULT_MAX_REF_IMAGES);
      const stylePrompt = parseFlag(argv, '--style-prompt') ?? payload.stylePrompt;
      const plan = await buildKeyframeAssemblyPlan(
        store,
        payload.shotPrompt ?? '',
        Array.isArray(payload.slots) ? payload.slots : [],
        { maxRefImages, stylePrompt },
      );
      console.log(JSON.stringify({ ok: true, maxRefImages, ...plan }, null, 2));
      return;
    }
    case 'acknowledge': {
      const lookId = parseFlag(argv, '--look-id');
      if (!lookId) throw new Error('Usage: acknowledge --look-id <lookId>');
      const look = await store.acknowledgeLookStale(lookId);
      const derived = await store.getDerivedIndex();
      console.log(JSON.stringify({ ok: true, look, staleLookIds: derived.staleLookIds }, null, 2));
      return;
    }
    case 'upsert-look': {
      const input = parseFlag(argv, '--input');
      if (!input) throw new Error('Usage: upsert-look --input <json-string-or-file>');
      const payload = (await readJsonArg(input)) as Parameters<GlobalAssetStore['upsertLook']>[0];
      const look = await store.upsertLook(payload);
      console.log(JSON.stringify({ ok: true, look }, null, 2));
      return;
    }
    default: {
      console.log([
        'Usage: node --experimental-strip-types scripts/global-assets-cli.ts <command> [options]',
        '',
        'Commands (zero server-side LLM calls, for external Agent takeover):',
        '  seed                         Seed sample short-drama global library',
        '  compact [--format text|json] [--base-ids id1,id2]  Export compact meta for Agent reading',
        '  lookup --key "lead|casual" [--scope global|episode]   Exact normalized key lookup',
        '  resolve --input <json|file> [--previous-look-ids id1,id2]  Validate & resolve LookMatchDecision',
        '  assemble --input <json|file> [--max-ref-images 12] [--style-prompt "..."]  Build read-only keyframe plan',
        '  acknowledge --look-id <id>   Confirm keeping a generated look image after parent change',
        '  save-file --from <src> --to <rel>  Copy a confirmed image into files/',
        '  upsert-asset --input <json|file>   Create/update a base character/prop/scene',
        '  upsert-look --input <json|file>    Create/update a derived look (default status: draft)',
        '  reconcile                    Scan files/ and rebuild derived-index.json',
        '  prefilter --text "<shot>"    Zero-LLM alias prefilter for candidate assets',
        '',
        'Common options:',
        '  --project-dir <projectRoot>  Required project directory (stores at <projectRoot>/global-assets/)',
        '  --store-dir <projectRoot>    Alias for --project-dir',
      ].join('\n'));
    }
  }
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
