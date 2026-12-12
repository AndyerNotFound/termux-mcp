const { z } = require('zod');
const { runCommand } = require('./command');
const { executionEnv, checkCommand, withWorkDirectory } = require('./execution-policy');
const { id, validateKeys, requireKeys, requestSchema, toolDefinition } = require('./execution-schema');

const schema = requestSchema({
  action: z.enum(['run', 'output', 'list', 'cancel']).optional(),
  command: z.string().min(1).max(65536).regex(/^[^\0]+$/).refine(text => text.trim().length > 0).optional(),
  run_in_background: z.boolean().optional(),
  task_id: id.optional(),
  incremental: z.boolean().optional().describe('Output only: return unread output by default, false for a full snapshot. Selectors always use the full snapshot.'),
}, (args, ctx) => {
  if (args.action === 'list') validateKeys(args, ['action'], ctx);
  else if (args.action === 'cancel' || args.action === 'output') {
    requireKeys(args, ['task_id'], ctx);
    validateKeys(args, args.action === 'cancel' ? ['action', 'task_id'] : ['action', 'task_id', 'incremental', 'result_selector'], ctx);
  } else {
    requireKeys(args, ['command'], ctx);
    if (args.task_id || args.incremental !== undefined || (args.run_in_background && args.cache === false)) {
      ctx.addIssue({ code: 'custom', message: 'Run does not accept task_id/incremental; background tasks require caching' });
    }
  }
});

const shellTool = toolDefinition('shell', 'Run a trusted Termux shell command (not sandboxed); optionally run_in_background. Use action output/cancel with task_id, or list. Tasks and result_id are scoped to the live MCP connection.', schema);

async function callShell(input, context) {
  const args = schema.parse(input);
  const { session, security, signal } = context;
  if (args.result_id) return session.execute('shell', args, security, signal);
  if (args.action && args.action !== 'run') return session.task(args, security, signal);
  checkCommand(security?.execution.intercept ?? [], args.command);
  return withWorkDirectory({ ...context, cwd: args.cwd, write: true }, cwd =>
    session.execute('shell', args, security, signal, (effective, onData) =>
      runCommand('sh', ['-c', args.command], { env: executionEnv(), cwd, signal: effective, onData,
        timeoutMs: args.timeout && args.timeout * 1000 })));
}

module.exports = { shellTool, callShell };
