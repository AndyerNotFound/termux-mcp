const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { z } = require('zod');
const { createFileHandler, BASE } = require('./files');
const { fileInputSchema } = require('./file-schema');
const { runCommand, commandFailed, formatCommand } = require('./command');
const { createManagedFileHandler, MANAGED_ACTIONS } = require('./managed-files');
const { readSecurity } = require('./security-config');
const { elevatedRead } = require('./shizuku');
const { logEvent } = require('./logging');
const { createExecutionSession } = require('./execution-session');
const { shellTool, callShell } = require('./shell-tool');
const { gitTool, callGit } = require('./git-tool');
const { testTool, callTest } = require('./test-tool');

const environmentArguments = z.object({ tool: z.string().min(1).max(512).regex(/^[A-Za-z0-9_./+-]+$/, 'Invalid tool name') }).strict();

const TOOLS = [
  shellTool,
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
}, shellTool, gitTool, testTool];

const EXECUTORS = new Map([['shell', callShell], ['git', callGit], ['test', callTest]]);

function toolError(error) {
  const code = error instanceof z.ZodError ? 'INVALID_REQUEST' : error.code || 'BACKEND_ERROR';
  return textResult('Error: ' + code + ': ' + errorMessage(error), true, { error_code: code });
}

/** @typedef {Parameters<typeof createFileHandler>[0] & {managedRoot?: string, elevatedRead?: Parameters<typeof createManagedFileHandler>[0]['elevatedRead']}} ToolOptions */

/** @param {ToolOptions} options */
function createToolHandler(options = {}) {
  const root = options.managedRoot;
  const file = root === undefined ? createFileHandler(options) : undefined;
  const managedFile = root !== undefined ? createManagedFileHandler({ elevatedRead, ...options, root }) : undefined;
  const session = createExecutionSession();
  const base = options.base ?? (managedFile ? BASE : process.cwd());
  let logLevel = 'warn';
  async function policy() {
    try {
      const security = await readSecurity(root);
      session.refresh(security);
      logLevel = security.logLevel;
      return security;
    } catch {
      session.reset();
      logEvent(logLevel, 'configuration_error');
      throw new Error('Invalid or unavailable MCP security configuration');
    }
  }
  async function listTools() {
    if (!managedFile) return TOOLS;
    const { execution } = await policy();
    return MANAGED_TOOLS.filter(tool => execution.tools.some(name => name === tool.name));
  }
  async function callTool(name, input, { signal = undefined } = {}) {
    if (managedFile) {
      let security;
      try { security = await policy(); }
      catch (error) { return textResult('Error: ' + error.message, true); }
      if (!security.execution.tools.includes(name)) {
        logEvent(security.logLevel, 'invalid_request');
        return textResult('Tool not available in managed MCP', true, { error_code: 'TOOL_DISABLED' });
      }
      try {
        const result = name === 'file'
          ? textResult(await managedFile(input, security, { signal }))
          : await EXECUTORS.get(name)(input, { session, signal, root, base, security });
        logEvent(security.logLevel, result.isError ? 'backend_error' : 'request_ok');
        return result;
      } catch (error) {
        logEvent(security.logLevel, error.code === 'MCP_ACCESS_DENIED' ? 'access_denied' :
          error instanceof z.ZodError ? 'invalid_request' : 'backend_error');
        return name === 'file' ? textResult('Error: ' + errorMessage(error), true) : toolError(error);
      }
    }
    try {
      if (name === 'shell') return await callShell(input, { session, signal, base });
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
      return name === 'shell' ? toolError(error) : textResult('Error: ' + errorMessage(error), true);
    }
  }
  return Object.assign(callTool, { listTools, close: session.close });
}

/** @param {ToolOptions} options */
function createServer(options = {}) {
  const server = new Server({ name: 'termux', version: '2.0.0' }, { capabilities: { tools: {} } });
  const callTool = createToolHandler(options);
  server.onclose = callTool.close;
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: await callTool.listTools() }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => callTool(request.params.name, request.params.arguments || {}, { signal: extra.signal }));
  return server;
}

module.exports = { createServer, createToolHandler, TOOLS };
