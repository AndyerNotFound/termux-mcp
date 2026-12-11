const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { z } = require('zod');

const common = {
  env: z.record(z.string(), z.string()).optional(),
  timeoutMs: z.number().int().positive().max(3_600_000).optional(),
  connectTimeoutMs: z.number().int().min(100).max(60_000).optional(),
};
const serverSchema = z.union([
  z.object({ url: z.string().url(), headers: z.record(z.string(), z.string()).optional(), transport: z.enum(['auto', 'sse', 'http']).default('auto'), ...common }).strict(),
  z.object({ command: z.string().min(1), args: z.array(z.string()).default([]), cwd: z.string().optional(), ...common }).strict(),
]);

function expandEnv(value, environment = process.env) {
  return value.replace(/\$\{([^}]+)\}/g, (_, name) => {
    if (environment[name] === undefined || environment[name] === '') throw new Error('Missing environment variable: ' + name);
    return environment[name];
  });
}

async function loadServers(configPath = process.env.MCP_SERVERS_FILE || path.join(os.homedir(), '.mcp_servers.json')) {
  let parsed;
  try { parsed = JSON.parse(await fs.readFile(configPath, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error('Cannot load MCP configuration: ' + (error instanceof SyntaxError ? 'invalid JSON' : error.code || 'read error'));
  }
  const candidate = parsed?.servers ?? parsed?.mcpServers ?? parsed;
  const validated = z.record(z.string().min(1), serverSchema).safeParse(candidate);
  if (!validated.success) throw new Error('Invalid MCP configuration: check server names and transport settings');
  return validated.data;
}

module.exports = { loadServers, expandEnv };
