const crypto = require('node:crypto');
const { loadServers } = require('./client-config');
const { connectServer } = require('./client-connection');
const { sanitizeSchema } = require('./client-schema');

function publicToolName(server, tool) {
  const clean = value => value.replace(/[^A-Za-z0-9_-]/g, '_');
  const digest = crypto.createHash('sha256').update(JSON.stringify([server, tool])).digest('hex').slice(0, 16);
  return clean(server).slice(0, 18) + '__' + clean(tool).slice(0, 24) + '__' + digest;
}

function resultText(result) {
  const texts = (result.content || []).map(item => {
    if (item.type === 'text') return item.text;
    if (item.type === 'image') return '[image: ' + (item.data?.length || 0) + ' base64 characters]';
    if (item.type === 'resource') return JSON.stringify(item.resource);
    return JSON.stringify(item);
  }).filter(Boolean);
  if (!texts.length && result.structuredContent) texts.push(JSON.stringify(result.structuredContent));
  return texts.join('\n') || '(工具无文本输出)';
}

/** Dependency injection is limited to I/O boundaries for regression tests. */
async function main(args = process.argv.slice(2), options = {}) {
  const output = options.output || console;
  const connect = options.connect || connectServer;
  const servers = options.servers || await loadServers();
  const names = Object.keys(servers);
  const command = args[0];
  if (command === 'servers') { output.log(names.length ? names.join('\n') : '(未配置服务器)'); return 0; }
  if (!['list', 'call'].includes(command)) throw new Error('用法: node .llm_mcp.js list|servers|call <工具或服务器::工具> <JSON>');
  if (!names.length) {
    if (command === 'list') { output.log('[]'); return 0; }
    throw new Error('未配置 MCP 服务器');
  }
  let input = {};
  const requested = args[1];
  if (command === 'call') {
    if (!requested) throw new Error('Tool name required');
    try { input = args[2] ? JSON.parse(args[2]) : {}; }
    catch { throw new Error('参数 JSON 无效'); }
    if (!input || Array.isArray(input) || typeof input !== 'object') throw new Error('Tool arguments must be a JSON object');
  }
  const separator = requested?.indexOf('::') ?? -1;
  const explicitServer = separator >= 0 ? requested.slice(0, separator) : undefined;
  const explicitTool = explicitServer ? requested.slice(separator + 2) : undefined;
  if (explicitServer && !Object.hasOwn(servers, explicitServer)) throw new Error('Unknown MCP server');
  const selectedNames = explicitServer ? [explicitServer] : names;
  const connections = [];
  const discovered = [];
  let discoveryFailed = false;
  try {
    for (const name of selectedNames) {
      try {
        const connection = await connect(servers[name]);
        connections.push(connection);
        for (const tool of await connection.listTools()) {
          discovered.push({ server: name, connection, tool, publicName: publicToolName(name, tool.name) });
        }
      } catch {
        discoveryFailed = true;
        // Do not print arbitrary transport errors: upstream messages may echo auth headers.
        output.error('[mcp] 服务器 ' + name + ' 连接或工具列表失败；检查配置、认证和网络');
      }
    }
    if (command === 'list') {
      output.log(JSON.stringify(discovered.map(item => ({
        type: 'function',
        function: {
          name: item.publicName,
          description: '[' + item.server + '] ' + (item.tool.description || item.tool.name),
          parameters: sanitizeSchema(item.tool.inputSchema),
        },
      }))));
      return discoveryFailed ? 1 : 0;
    }
    const matches = discovered.filter(item => explicitServer
      ? item.server === explicitServer && item.tool.name === explicitTool
      : item.publicName === requested || item.tool.name === requested);
    if (!explicitServer && discoveryFailed && !matches.some(item => item.publicName === requested)) {
      throw new Error('Tool discovery incomplete; use server::tool to choose a server explicitly');
    }
    if (!matches.length) throw new Error('未找到工具');
    if (matches.length !== 1) throw new Error('Ambiguous tool name; use a listed qualified name or server::tool');
    const target = matches[0];
    let result;
    try { result = await target.connection.callTool(target.tool.name, input); }
    catch { throw new Error('Tool call failed or its outcome is unknown; no automatic retry was attempted'); }
    output.log(resultText(result));
    return result.isError ? 1 : 0;
  } finally {
    const closed = await Promise.allSettled(connections.map(connection => connection.close()));
    if (closed.some(result => result.status === 'rejected')) output.error('[mcp] A session could not be cleanly closed');
  }
}

module.exports = { main, publicToolName, resultText };
