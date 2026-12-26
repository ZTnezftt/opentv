import assert from 'node:assert/strict';
import { globalAssetTools } from './global-assets-mcp.test.ts';
import { interactiveTools, requiredFields, type InputSchema } from './interactive-mcp.test.ts';

export function toolContract(tools: Array<{ name: string; inputSchema: InputSchema }>) {
  assert.equal(tools.length, Object.keys(publishedTools).length);
  return Object.fromEntries(tools.map(({ name, inputSchema }) => [name, requiredFields(inputSchema)]));
}

export const publishedTools = {
  opentv_account_login: [],
  opentv_account_status: [],
  opentv_adapt_analyze: [],
  opentv_adapt_build_workflow: ['analysisId'],
  opentv_adapt_draft_script: ['analysisId'],
  opentv_adapt_get_source: ['analysisId'],
  opentv_adapt_list_sources: [],
  opentv_add_node: ['position.x', 'position.y', 'projectId', 'type'],
  opentv_analyze_reference: ['projectId'],
  opentv_batch_build_workflow: ['nodes', 'nodes[].position.x', 'nodes[].position.y', 'nodes[].type', 'projectId'],
  opentv_build_3d_sculta: [],
  opentv_cancel_job: ['jobId'],
  opentv_connect_nodes: ['projectId', 'source', 'target'],
  opentv_create_canvas: ['projectId'],
  opentv_create_project: ['name'],
  opentv_delete_node: ['nodeId', 'projectId'],
  opentv_disconnect_nodes: ['projectId'],
  opentv_doctor: [],
  opentv_export_project: ['projectId'],
  opentv_extract_entities: ['projectId'],
  opentv_get_canvas: ['projectId'],
  opentv_get_job: ['jobId'],
  opentv_get_node: ['nodeId', 'projectId'],
  opentv_import_asset: ['position.x', 'position.y', 'projectId'],
  opentv_inspect_media: [],
  opentv_instantiate_template: ['templateId'],
  ...globalAssetTools,
  ...interactiveTools,
  opentv_list_assets: ['projectId'],
  opentv_list_canvases: ['projectId'],
  opentv_list_jobs: [],
  opentv_list_models: [],
  opentv_list_projects: [],
  opentv_list_templates: [],
  opentv_local_h3_status: [],
  opentv_open_preview: [],
  opentv_open_project: [],
  opentv_render_3d_views: ['glbRelativePath'],
  opentv_run_node: ['nodeId', 'projectId'],
  opentv_run_workflow: ['projectId'],
  opentv_stage_update: [
    'actors[].color', 'actors[].id', 'actors[].label', 'actors[].position',
    'cameras[].id', 'cameras[].label', 'cameras[].position', 'cameras[].target',
  ],
  opentv_stitch_video: ['audioPaths[].path', 'clipPaths', 'projectId', 'subtitles[].endSec', 'subtitles[].startSec', 'subtitles[].text'],
  opentv_update_node: ['nodeId', 'position.x', 'position.y', 'projectId'],
};
