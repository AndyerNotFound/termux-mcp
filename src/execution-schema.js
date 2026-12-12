const { z } = require('zod');
const { selectorSchema } = require('./result-selector');

const id = z.string().regex(/^[a-f0-9]{32}$/);
const nonempty = z.string().min(1).max(4096).regex(/^[^\0]+$/);
const executionFields = {
  cwd: nonempty.optional(),
  timeout: z.number().int().min(1).max(3600).optional().describe('Seconds, default 120. Also increase the client timeout for long calls.'),
  cache: z.boolean().optional().describe('Retain a foreground result in this session for up to five minutes (default true).'),
  result_id: id.optional().describe('Replay a completed result without re-executing. Only result_selector may accompany this.'),
  result_selector: selectorSchema.optional(),
};

function validateKeys(input, allowed, ctx) {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) ctx.addIssue({ code: 'custom', path: [key], message: 'Unexpected for this operation' });
  }
}

function requireKeys(input, names, ctx) {
  for (const key of names) {
    if (input[key] === undefined) ctx.addIssue({ code: 'custom', path: [key], message: 'Required for this operation' });
  }
}

/** Keep the public schema an object for function tool clients. Enforce the
 * mutually exclusive run/replay/task forms before dispatching any process.
 * @template {z.ZodRawShape} T
 * @param {T} fields
 * @param {(args: any, ctx: z.RefinementCtx) => void} validate
 */
function requestSchema(fields, validate) {
  return z.strictObject({ ...executionFields, ...fields }).superRefine((args, ctx) => {
    if ('result_id' in args && args.result_id) validateKeys(args, ['result_id', 'result_selector'], ctx);
    else validate(args, ctx);
  });
}

function toolDefinition(name, description, schema) {
  const json = z.toJSONSchema(schema, { target: 'draft-7', io: 'input' });
  delete json.$schema;
  return { name, description, inputSchema: { ...json, type: /** @type {const} */ ('object') } };
}

module.exports = { id, nonempty, executionFields, validateKeys, requireKeys, requestSchema, toolDefinition };
