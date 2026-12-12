const path = require('node:path');
const { z } = require('zod');
const { absoluteTarget, INSTANCE_ID } = require('./install-layout');
const { privateConfig, readPrivateJson, writePrivateJson, withStateLock } = require('./private-state');

const REGISTRY = '.mcptcl-installs.json';
const LIMIT = 128 * 1024;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const canonical = z.string().refine(value => {
  try { return absoluteTarget(value) === value; }
  catch { return false; }
});
const schema = z.strictObject({ version: z.literal(1), installs: z.array(z.strictObject({
  id: z.string().regex(INSTANCE_ID),
  path: canonical,
  name: z.string().regex(NAME).nullable(),
})).max(256) });

function checked(value) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error('安装管理注册表无效');
  const state = parsed.data;
  for (const field of ['id', 'path', 'name']) {
    const values = state.installs.map(entry => entry[field]).filter(item => item !== null);
    if (new Set(values).size !== values.length) throw new Error('安装管理注册表有重复记录');
  }
  return state;
}

async function readRegistry(root) {
  const file = path.join(await privateConfig(root), REGISTRY);
  const existing = await readPrivateJson(file, LIMIT, { optional: true });
  return checked(existing === undefined ? { version: 1, installs: [] } : existing);
}

async function withRegistry(root, operation) {
  const config = await privateConfig(root);
  const file = path.join(config, REGISTRY);
  return withStateLock(config, 'installs', async () => {
    const state = await readRegistry(root);
    return operation(state.installs, async installs => writePrivateJson(file, checked({ version: 1, installs }), LIMIT));
  });
}

function lookup(installs, key) {
  if (path.isAbsolute(key)) {
    const target = absoluteTarget(key);
    return { target, entry: installs.find(item => item.path === target) };
  }
  if (!NAME.test(key)) throw new Error('请指定绝对安装路径，或有效的安装管理名称');
  const entry = installs.find(item => item.name === key);
  if (!entry) throw new Error('未找到安装名称: ' + key);
  return { target: entry.path, entry };
}

module.exports = { REGISTRY, NAME, readRegistry, withRegistry, lookup };
