const { connectServer } = require('../src/client-connection');

async function smoke() {
  if (!process.env.MCP_AUTH_TOKEN) throw new Error('MCP_AUTH_TOKEN is required');
  const connection = await connectServer({
    url: process.env.MCP_URL || 'http://127.0.0.1:6218/sse',
    headers: { Authorization: 'Bearer ${MCP_AUTH_TOKEN}' },
    timeoutMs: 15_000,
  });
  try {
    const tools = await connection.listTools();
    if (!tools.some(tool => tool.name === 'shell')) throw new Error('shell tool missing');
    const result = await connection.callTool('shell', { command: 'printf mcp_bash_works' });
    if (result.isError || !result.content.some(item => item.type === 'text' && item.text === 'mcp_bash_works')) {
      throw new Error('Unexpected shell result');
    }
    console.log('PASS: authenticated initialize, tools/list, tools/call and shell output');
  } finally { await connection.close(); }
}

if (require.main === module) {
  smoke().catch(() => { console.error('FAIL: MCP smoke test; check server URL, authentication and tool result'); process.exitCode = 1; });
}

module.exports = { smoke };
