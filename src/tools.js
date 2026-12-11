const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { z } = require('zod');
const { createFileHandler } = require('./files');
const { fileInputSchema } = require('./file-schema');
const { runCommand, commandFailed, formatCommand } = require('./command');

const shellArguments = z.object({ command: z.string().min(1).max(1024 * 1024) }).strict();
const environmentArguments = z.object({ tool: z.string().min(1).max(512).regex(/^[A-Za-z0-9_./+-]+$/, 'Invalid tool name') }).strict();

const TOOLS = [
  { name: 'shell', description: 'Execute arbitrary shell commands with timeout and bounded output. Avoid hanging termux-api commands.',
    inputSchema: { type: 'object', properties: { command: { type: 'string', minLength: 1, maxLength: 1048576 } }, required: ['command'], additionalProperties: false } },
  { name: 'check_environment', description: 'Check whether an executable is installed; does not execute tool-name expressions.',
    inputSchema: { type: 'object', properties: { tool: { type: 'string', minLength: 1, maxLength: 512, pattern: '^[A-Za-z0-9_./+-]+$' } }, required: ['tool'], additionalProperties: false },
    annotations: { readOnlyHint: true } },
  { name: 'file', description: 'File operations. Relative paths start at /storage/emulated/0/Download/Termux/ (not a sandbox); absolute paths are allowed. find skips symlinks. Reads/searches are bounded; extract defaults to the archive directory.', inputSchema: fileInputSchema },
];

function textResult(text, isError = false, structuredContent = undefined) {
  return { content: [{ type: 'text', text }], isError, ...(structuredContent ? { structuredContent } : {}) };
}

function createToolHandler(options = {}) {
  const file = createFileHandler(options);
  return async function callTool(name, input, { signal = undefined } = {}) {
    try {
      if (name === 'shell') {
        const { command } = shellArguments.parse(input);
        const result = await runCommand('sh', ['-c', command], { signal });
        return textResult(formatCommand(result), commandFailed(result), result);
      }
      if (name === 'check_environment') {
        const { tool } = environmentArguments.parse(input);
        const result = await runCommand('sh', ['-c', 'command -v "$1" >/dev/null 2>&1', 'mcp-check', tool], { timeoutMs: 10_000, signal });
        if (!commandFailed(result)) return textResult('✅ ' + tool + ' is installed.');
        if (result.timedOut || result.cancelled || result.error) return textResult(formatCommand(result), true);
        const suggestions = { python: 'python', ffmpeg: 'ffmpeg', git: 'git', node: 'nodejs', npm: 'nodejs', adb: 'android-tools' };
        return textResult('❌ ' + tool + ' not found.\n建议: pkg install ' + (suggestions[tool] || tool), true);
      }
      if (name === 'file') return textResult(await file(input, { signal }));
      return textResult('Unknown tool: ' + name, true);
    } catch (error) {
      const message = error instanceof z.ZodError ? error.issues.map(issue => issue.path.join('.') + ': ' + issue.message).join('; ') : error.message;
      return textResult('Error: ' + message, true);
    }
  };
}

function createServer(options = {}) {
  const server = new Server({ name: 'termux', version: '2.0.0' }, { capabilities: { tools: {} } });
  const callTool = createToolHandler(options);
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => callTool(request.params.name, request.params.arguments || {}, { signal: extra.signal }));
  return server;
}

module.exports = { createServer, createToolHandler, TOOLS };
