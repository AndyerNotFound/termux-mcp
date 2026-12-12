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
    if (tools.some(tool => tool.name === 'shell')) {
      if (process.env.MCP_EXPECT_MANAGED === '1') throw new Error('shell is unexpectedly enabled');
      const result = await connection.callTool('shell', { command: 'printf mcp_bash_works' });
      if (result.isError || !result.content.some(item => item.type === 'text' && item.text === 'mcp_bash_works')) {
        throw new Error('Unexpected shell result');
      }
      console.log('PASS: authenticated initialize, tools/list, tools/call and shell output');
    } else {
      if (tools.length !== 1 || tools[0].name !== 'file') throw new Error('unexpected managed tool list');
      // Verify the dispatch boundary too; this harmless tool name must be
      // blocked even if a client skips discovery.
      const shell = await connection.callTool('shell', { command: 'printf mcp_smoke' });
      if (!shell.isError || !shell.content.some(item => item.type === 'text' && item.text === 'Tool not available in managed MCP')) {
        throw new Error('Direct shell call was not denied');
      }
      const result = await connection.callTool('file', { action: 'info', target: '/proc/self' });
      if (!result.isError || !result.content.some(item => item.type === 'text' && item.text === 'Error: MCP path access denied')) {
        throw new Error('Protected path was not denied');
      }
      console.log('PASS: authenticated initialize, managed file tool and protected-path denial');
    }
  } finally { await connection.close(); }
}

if (require.main === module) {
  smoke().catch(() => { console.error('FAIL: MCP smoke test; check server URL, authentication and tool result'); process.exitCode = 1; });
}

module.exports = { smoke };
