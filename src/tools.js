const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { z } = require('zod');
const { createFileHandler } = require('./files');
const { fileInputSchema } = require('./file-schema');
const { runCommand, commandFailed, formatCommand } = require('./command');
const { createManagedFileHandler, MANAGED_ACTIONS } = require('./managed-files');
const { readSecurity } = require('./security-config');
const { elevatedRead } = require('./shizuku');
const { logEvent } = require('./logging');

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

function errorMessage(error) {
  return error instanceof z.ZodError ? error.issues.map(issue => issue.path.join('.') + ': ' + issue.message).join('; ') : error.message;
}

const MANAGED_TOOLS = [{
  name: 'file',
  description: 'Path-scoped file operations. Access is denied unless granted by mcptcl chmod. Symlinks and hard links are not followed. Copy and move require regular files; only empty directories can be deleted.',
  inputSchema: {
    ...fileInputSchema,
    properties: { ...fileInputSchema.properties, action: { type: 'string', enum: MANAGED_ACTIONS } },
  },
}];

/** @typedef {Parameters<typeof createFileHandler>[0] & {managedRoot?: string, elevatedRead?: Parameters<typeof createManagedFileHandler>[0]['elevatedRead']}} ToolOptions */

/** @param {ToolOptions} options */
function createToolHandler(options = {}) {
  const root = options.managedRoot;
  const file = root === undefined ? createFileHandler(options) : undefined;
  const managedFile = root !== undefined ? createManagedFileHandler({ elevatedRead, ...options, root }) : undefined;
  let logLevel = 'warn';
  return async function callTool(name, input, { signal = undefined } = {}) {
    if (managedFile) {
      let security;
      try {
        security = await readSecurity(root);
        logLevel = security.logLevel;
      } catch {
        logEvent(logLevel, 'configuration_error');
        return textResult('Error: Invalid or unavailable MCP security configuration', true);
      }
      if (name !== 'file') {
        logEvent(security.logLevel, 'invalid_request');
        return textResult('Tool not available in managed MCP', true);
      }
      try {
        const result = await managedFile(input, security, { signal });
        logEvent(security.logLevel, 'request_ok');
        return textResult(result);
      } catch (error) {
        logEvent(security.logLevel, error.code === 'MCP_ACCESS_DENIED' ? 'access_denied' :
          error instanceof z.ZodError ? 'invalid_request' : 'backend_error');
        return textResult('Error: ' + errorMessage(error), true);
      }
    }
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
      return textResult('Error: ' + errorMessage(error), true);
    }
  };
}

/** @param {ToolOptions} options */
function createServer(options = {}) {
  const server = new Server({ name: 'termux', version: '2.0.0' }, { capabilities: { tools: {} } });
  const callTool = createToolHandler(options);
  const tools = options.managedRoot === undefined ? TOOLS : MANAGED_TOOLS;
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => callTool(request.params.name, request.params.arguments || {}, { signal: extra.signal }));
  return server;
}

module.exports = { createServer, createToolHandler, TOOLS };
