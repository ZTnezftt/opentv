import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createGlobalAssetsMcpTools } from '../server/mcp/global-assets-tools.ts';
import { createDefaultMcpDeps, listMcpToolSchemas } from '../server/mcp/tools.ts';
import { requiredFields } from './interactive-mcp.test.ts';

// Keep these expectations independent from the implementation used to publish both transports.
export const globalAssetTools = {
  opentv_list_looks: ['projectId'],
  opentv_prefilter_global_assets: ['projectId', 'text'],
  opentv_resolve_looks: [
    'projectId', 'proposedNewLooks[].components', 'proposedNewLooks[].components.base',
    'proposedNewLooks[].key', 'proposedNewLooks[].role',
  ],
  opentv_upsert_global_asset: ['name', 'projectId', 'tier'],
  opentv_upsert_global_look: ['baseId', 'components', 'components.base', 'key', 'name', 'projectId', 'role'],
  opentv_assemble_keyframe: ['projectId', 'slots', 'slots[].slot'],
  opentv_acknowledge_look_stale: ['lookId', 'projectId'],
  opentv_reconcile_global_assets: ['projectId'],
};

if (import.meta.main) {
  test('project asset tools publish required fields and read-only hints', () => {
    const names = new Set(createGlobalAssetsMcpTools().map(tool => tool.name));
    const tools = listMcpToolSchemas().filter(tool => names.has(tool.name));
    assert.deepEqual(Object.fromEntries(tools.map(t => [t.name, requiredFields(t.inputSchema)])), globalAssetTools);
    assert.deepEqual(tools.filter(t => t.annotations?.readOnlyHint).map(t => t.name).sort(), [
      'opentv_assemble_keyframe', 'opentv_list_looks', 'opentv_prefilter_global_assets', 'opentv_resolve_looks',
    ]);
  });

  test('asset handlers require a valid, accessible project before reading or writing the library', async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-asset-mcp-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const deps = createDefaultMcpDeps({ projectsRoot: root, configPath: path.join(root, 'config.json') });
    const { project } = await deps.projectStore.createProject({ name: 'Fixture' });
    const tools = createGlobalAssetsMcpTools();
    const validInputs: Record<keyof typeof globalAssetTools, Record<string, unknown>> = {
      opentv_list_looks: {},
      opentv_prefilter_global_assets: { text: 'lead' },
      opentv_resolve_looks: {},
      opentv_upsert_global_asset: { tier: 'character', name: 'Lead' },
      opentv_upsert_global_look: { baseId: 'a', components: { base: 'a' }, key: 'lead', name: 'day', role: 'lead' },
      opentv_assemble_keyframe: { slots: [] },
      opentv_acknowledge_look_stale: { lookId: 'look' },
      opentv_reconcile_global_assets: {},
    };
    for (const [name, args] of Object.entries(validInputs)) {
      const tool = tools.find(item => item.name === name)!;
      for (const invalid of [args, { ...args, projectId: '' }]) {
        await assert.rejects(tool.handler(invalid, deps), /projectId/, name);
      }
      await assert.rejects(tool.handler({ ...args, projectId: project.id }, {
        ...deps, canAccessProject: () => false,
      }), /Project not found/, name);
    }
    const assemble = tools.find(tool => tool.name === 'opentv_assemble_keyframe')!;
    const plan = await assemble.handler({ projectId: project.id, slots: [{ slot: 'lead', inlineText: 'Lead' }] }, deps);
    assert.equal(plan.projectId, project.id);
    assert.equal(plan.assetSystemVersion, 2);
    assert.deepEqual(plan.promptSegments, ['Lead']);
  });
}
