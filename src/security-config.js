const path = require('node:path');
const { z } = require('zod');
const { MODES, resolvePolicyPath, createPathPolicy } = require('./path-policy');
const { privateConfig, readPrivateJson, writePrivateJson, withStateLock } = require('./private-state');

const FILE = 'security.json';
const LIMIT = 256 * 1024;
const MAX_RULES = 1024;
const LOG_LEVELS = ['error', 'warn', 'debug', 'off'];
const canonical = z.string().refine(value => {
  try { return path.isAbsolute(value) && resolvePolicyPath('/', value) === value; }
  catch { return false; }
});
const schema = z.strictObject({
  version: z.literal(1),
  execution: require('./execution-policy').executionSchema(canonical),
  rules: z.array(z.strictObject({ path: canonical, mode: z.enum(['000', '400', '600']) })).max(MAX_RULES),
  shizuku: z.strictObject({
    directory: canonical.nullable(), enabled: z.boolean(),
    fingerprints: z.strictObject({ rish: z.string().regex(/^[a-f0-9]{64}$/), dex: z.string().regex(/^[a-f0-9]{64}$/) }).optional(),
  }),
  logLevel: z.enum(['error', 'warn', 'debug', 'off']),
});

function defaultSecurity() {
  return { version: 1, rules: [], shizuku: { directory: null, enabled: false }, logLevel: 'warn' };
}

function validateSecurity(value) {
  const decoded = schema.safeParse(value);
  if (!decoded.success) throw new Error('Invalid MCP security configuration');
  const config = decoded.data;
  if ((config.shizuku.enabled && (!config.shizuku.directory || !config.shizuku.fingerprints)) ||
      (!config.shizuku.directory && config.shizuku.fingerprints) || new Set(config.rules.map(item => item.path)).size !== config.rules.length) {
    throw new Error('Invalid MCP security configuration');
  }
  return config;
}

async function readAt(directory) {
  const stored = await readPrivateJson(path.join(directory, FILE), LIMIT, { optional: true });
  return stored === undefined ? validateSecurity(defaultSecurity()) : validateSecurity(stored);
}

async function readSecurity(root) {
  return readAt(await privateConfig(root));
}

async function updateSecurity(root, change) {
  const config = await privateConfig(root);
  return withStateLock(config, 'security', async () => {
    const security = await readAt(config);
    await change(security);
    const checked = validateSecurity(security);
    await writePrivateJson(path.join(config, FILE), checked, LIMIT);
    return checked;
  });
}

async function setRule(root, mode, target) {
  if (!MODES.has(mode)) throw new Error('权限值必须为 000（拒绝）、400（只读）或 600（读写）');
  return updateSecurity(root, security => {
    const protectedPaths = [root, ...(security.shizuku.directory ? [security.shizuku.directory] : [])];
    if (mode !== '000' && createPathPolicy([], protectedPaths).isProtected(target)) {
      throw new Error('此路径属于受保护的 MCP 或系统文件');
    }
    const previous = security.rules.findIndex(rule => rule.path === target);
    if (previous === -1) security.rules.push({ path: target, mode });
    else security.rules[previous].mode = mode;
  });
}

module.exports = { readSecurity, updateSecurity, setRule, defaultSecurity, LOG_LEVELS };
