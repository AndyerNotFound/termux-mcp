const path = require('node:path');

const MODES = new Set(['000', '400', '600']);
const MAX_PATH_BYTES = 4096;
const RESERVED_PREFIXES = ['.mcp-write-', '.mcptcl-', '.termux-mcp-stage.', '.termux-mcp-previous.', '.l2s.'];
const AUTH_FILES = new Set(['installation.json', 'rish', 'rish_shizuku.dex']);

function resolvePolicyPath(base, value) {
  if (typeof value !== 'string' || !value || /[\x00-\x1f\x7f\uD800-\uDFFF]/u.test(value) || Buffer.byteLength(value) > MAX_PATH_BYTES) {
    throw new Error('Invalid MCP path');
  }
  const target = path.resolve(base, value);
  if (Buffer.byteLength(target) > MAX_PATH_BYTES) throw new Error('Invalid MCP path');
  return target;
}

function pathWithin(parent, target) {
  return parent === target || target.startsWith(parent === '/' ? parent : parent + '/');
}

function accessDenied() {
  return Object.assign(new Error('MCP path access denied'), { code: 'MCP_ACCESS_DENIED' });
}

/** Rules are keyed by normalized absolute path, not textual path prefixes. */
function createPathPolicy(rules, protectedPaths = []) {
  const modes = new Map(rules.map(rule => [rule.path, rule.mode]));
  const roots = ['/proc', '/sys', '/dev', ...(process.env.PREFIX && path.isAbsolute(process.env.PREFIX) ? [path.resolve(process.env.PREFIX)] : []), ...protectedPaths];

  function isProtected(target) {
    return roots.some(root => pathWithin(root, target)) ||
      target.split('/').some(part => AUTH_FILES.has(part) || RESERVED_PREFIXES.some(prefix => part.startsWith(prefix)));
  }

  /** @param {string} target @param {'read' | 'write'} access */
  function allows(target, access) {
    if (isProtected(target)) return false;
    for (let current = target;; current = path.dirname(current)) {
      const mode = modes.get(current);
      if (mode !== undefined) return mode === '600' || (mode === '400' && access === 'read');
      if (current === '/') return false;
    }
  }

  /** @param {string} target @param {'read' | 'write'} access */
  function assert(target, access) {
    if (!allows(target, access)) throw accessDenied();
  }

  return { allows, assert, isProtected };
}

module.exports = { MODES, resolvePolicyPath, createPathPolicy, accessDenied, pathWithin };
