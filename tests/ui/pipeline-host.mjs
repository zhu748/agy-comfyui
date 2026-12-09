// Loopback integration test only: a host copies bytes returned by resources/read into a
// sandboxed iframe and forwards tools/call to an actual MCP stdio client, never to HTTP in the frame.
const app = document.querySelector('iframe');
const records = (window.records = { tools: [], messages: [], errors: [] });
const aborts = new Map();
const emit = (p) => app.contentWindow.postMessage({ jsonrpc: '2.0', ...p }, '*');
window.addEventListener('message', async (e) => {
  if (e.source !== app.contentWindow || e.data?.jsonrpc !== '2.0' || typeof e.data.method !== 'string')
    return;
  const { id, method, params } = e.data;
  try {
    if (method === 'ui/initialize') {
      emit({
        id,
        result: {
          protocolVersion: params.protocolVersion,
          hostInfo: { name: 'Local acceptance harness', version: '1.0.0' },
          hostCapabilities: { serverTools: {}, message: { text: {}, image: {} } },
          hostContext: { theme: 'light', displayMode: 'inline' },
        },
      });
      return;
    }
    if (method === 'ui/notifications/initialized') {
      emit({ method: 'ui/notifications/tool-result', params: await window.initialScene() });
      return;
    }
    if (method === 'notifications/cancelled') {
      await window.abortRelay(params.requestId);
      return;
    }
    if (method === 'tools/call') {
      records.tools.push(params.name);
      const result = await window.proxyTool(id, params);
      emit({ id, result });
      return;
    }
    if (method === 'ui/message') {
      records.messages.push(params);
      emit({ id, result: {} });
      return;
    }
    if (id !== undefined) emit({ id, error: { code: -32601, message: 'Not supported' } });
  } catch (e) {
    records.errors.push(String(e));
    if (id !== undefined) emit({ id, error: { code: -32603, message: String(e) } });
  }
});
app.src = '/studio';
