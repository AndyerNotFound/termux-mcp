const { z } = require('zod');
const { processText } = require('./text');
const { MAX_OUTPUT_BYTES, commandFailed, formatCommand } = require('./command');

const line = z.number().int().min(1).max(MAX_OUTPUT_BYTES);
const pagination = {
  stream: z.enum(['stdout', 'stderr', 'both']).optional(),
  offset: z.number().int().min(0).max(MAX_OUTPUT_BYTES).optional(),
  limit: z.number().int().min(1).max(10000).optional(),
  show_line_numbers: z.boolean().optional(),
};
const selectorSchema = z.union([
  z.strictObject({ mode: z.literal('line_range'), start_line: line.optional(), end_line: line.optional(),
    ranges: z.array(z.tuple([line, line])).min(1).max(32).optional(), ...pagination })
    .refine(s => s.ranges ? s.start_line === undefined && s.end_line === undefined && s.ranges.every(([a, b]) => a <= b)
      : s.start_line <= s.end_line, 'Use inclusive start_line/end_line or ranges, not both'),
  z.strictObject({ mode: z.literal('line_match'), field: z.string().min(1).max(2048).optional(),
    regex: z.string().min(1).max(2048).optional(), ignore_case: z.boolean().optional(),
    context_before: z.number().int().min(0).max(100).optional(), context_after: z.number().int().min(0).max(100).optional(),
    ...pagination }).refine(s => (s.regex === undefined) !== (s.field === undefined), 'Provide either field or regex')
    .refine(s => { try { if (s.regex) new RegExp(s.regex); return true; } catch { return false; } }, 'Invalid regex'),
  z.strictObject({ mode: z.enum(['head', 'tail']), lines: z.number().int().min(0).max(10000), ...pagination }),
  z.strictObject({ mode: z.literal('json_pointer'), pointer: z.string().max(4096).regex(/^(?:\/(?:[^~]|~[01])*)?$/),
    stream: z.enum(['stdout', 'stderr']).optional() }),
]);

function pointerValue(root, pointer) {
  let value = root;
  for (const part of pointer.split('/').slice(1)) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key) ||
        (Array.isArray(value) && !/^(?:0|[1-9]\d*)$/.test(key))) throw new Error('JSON pointer not found');
    value = value[key];
  }
  return value;
}

function envelope(text, isError, structuredContent) {
  return { content: [{ type: 'text', text }], isError, structuredContent };
}

function failureCode(result) {
  if (result.cancelled) return 'CANCELLED';
  if (result.timedOut) return 'TIMEOUT';
  if (result.outputLimit) return 'OUTPUT_LIMIT_EXCEEDED';
  if (result.error_code) return result.error_code;
  if (commandFailed(result)) return 'COMMAND_FAILED';
}

// Keep execution status outside the selection. Never duplicate unselected
// text or a full test report in structuredContent after filtering.
async function renderResult(result, selector, extra, signal) {
  const { stdout, stderr, report, ...meta } = result;
  const error_code = extra.status === 'running' ? undefined : failureCode(result);
  const failed = Boolean(error_code);
  const status = { ...meta, ...extra, ...(failed ? { error_code } : {}) };
  if (!selector) {
    const data = report ? { ...report, ...status } : { ...status, stdout, stderr };
    const text = extra.status === 'running' ? [stdout, stderr].filter(Boolean).join('\n') || '(running)' : formatCommand(result);
    return envelope(text, failed, data);
  }
  try {
    let selection;
    if (selector.mode === 'json_pointer') {
      const root = !selector.stream && report ? report : JSON.parse(selector.stream === 'stderr' ? stderr : stdout);
      const value = pointerValue(root, selector.pointer);
      const text = JSON.stringify(value);
      if (Buffer.byteLength(text) > MAX_OUTPUT_BYTES) throw new Error('JSON selection too large');
      selection = { value, text };
    } else {
      const text = selector.stream === 'stdout' ? stdout : selector.stream === 'stderr' ? stderr :
        (stdout && stderr && !stdout.endsWith('\n') ? stdout + '\n' + stderr : stdout + stderr);
      selection = await processText({ action: 'select_lines', text, selector, maxBytes: MAX_OUTPUT_BYTES }, { signal });
    }
    const suffix = failed ? '\n' + error_code + ' (exit: ' + (result.code ?? 'none') + ')' : '';
    const text = selection.returned_lines === 0 ? '(no matching output)' : selection.text;
    return envelope(text + suffix, failed, { ...status, selection });
  } catch {
    return envelope('RESULT_SELECTION_FAILED: output unavailable for this selector; command was not retried.', true,
      { ...status, error_code: error_code || 'RESULT_SELECTION_FAILED', selection_error: true });
  }
}

module.exports = { selectorSchema, renderResult, envelope, pointerValue };
