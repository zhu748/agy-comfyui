// Separate public entry points even for malformed/missing keys. Do not fall back
// from a scoped request to the global store, including when a host lacks an alias.
const sharedNames = new Set([
  'connect', 'system_info', 'list_models', 'list_nodes', 'list_workflows',
  'get_workflow', 'validate_workflow', 'import_workflow', 'run_workflow',
  'wait_job', 'watch_job', 'get_job', 'list_jobs', 'cancel_job', 'get_outputs',
  'upload_media', 'workflow_skill', 'open_panel',
]);
export function integratedScopedTool(name: string): string {
  return (sharedNames.has(name) ? 'comfyui_session_' : 'comfyui_') + name;
}
