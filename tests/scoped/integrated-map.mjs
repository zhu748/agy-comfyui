// Acceptance tests use the declared host MCP, not a detached private server.
import path from 'node:path';
// The old explicit bearer input is accepted by canonical names, never a second published catalog.
export const publishedTool=(key)=>'comfyui_'+key;
export const executable=(bundle,name)=>path.join(bundle,'dist',name==='configure'?'scoped/configure.mjs':name==='hook'?'scoped/hook.mjs':name==='server'?'mcp-server.mjs':name+'.mjs');
