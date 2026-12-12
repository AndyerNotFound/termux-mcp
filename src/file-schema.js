const { z } = require('zod');

const FILE_ACTIONS = [
  'list', 'read_file', 'create_file', 'create_dir', 'delete', 'copy', 'move',
  'append', 'head', 'tail', 'search', 'replace', 'extract_lines', 'info',
  'hash', 'compress', 'extract', 'find', 'chmod', 'wc',
];

const fileArguments = z.object({
  action: z.enum(FILE_ACTIONS),
  target: z.string().min(1).max(4096),
  dest: z.string().min(1).max(4096).optional(),
  content: z.string().max(8 * 1024 * 1024).optional(),
  searchPattern: z.string().max(8192).optional(),
  replaceWith: z.string().max(8 * 1024 * 1024).optional(),
  useRegex: z.boolean().default(false),
  lines: z.number().int().min(0).max(100_000).default(10),
  algorithm: z.enum(['md5', 'sha1', 'sha256']).default('md5'),
  pattern: z.string().max(1024).default('*'),
  mode: z.string().regex(/^[0-7]{3,4}$/, 'mode must contain 3 or 4 octal digits').default('644'),
}).strict().superRefine((args, ctx) => {
  const required = [];
  if (['copy', 'move'].includes(args.action)) required.push('dest');
  if (['create_file', 'append'].includes(args.action)) required.push('content');
  if (['search', 'replace', 'extract_lines'].includes(args.action)) required.push('searchPattern');
  if (args.action === 'replace') required.push('replaceWith');
  for (const key of required) {
    if (args[key] === undefined) ctx.addIssue({ code: 'custom', path: [key], message: key + ' required for ' + args.action });
  }
  if (args.action === 'replace' && args.searchPattern === '') {
    ctx.addIssue({ code: 'custom', path: ['searchPattern'], message: 'replace requires a non-empty searchPattern' });
  }
});

const fileInputSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', enum: FILE_ACTIONS },
    target: { type: 'string', minLength: 1, maxLength: 4096 },
    dest: { type: 'string', minLength: 1, maxLength: 4096 },
    content: { type: 'string', maxLength: 8388608 },
    searchPattern: { type: 'string', maxLength: 8192 },
    replaceWith: { type: 'string', maxLength: 8388608, description: 'Literal replacement text when useRegex=false; JS replacement syntax when true' },
    useRegex: { type: 'boolean', default: false },
    lines: { type: 'integer', minimum: 0, maximum: 100000, default: 10 },
    algorithm: { type: 'string', enum: ['md5', 'sha1', 'sha256'], default: 'md5' },
    pattern: { type: 'string', maxLength: 1024, default: '*' },
    mode: { type: 'string', pattern: '^[0-7]{3,4}$', default: '644' },
  },
  required: ['action', 'target'],
  allOf: [
    { if: { properties: { action: { enum: ['copy', 'move'] } } }, then: { required: ['dest'] } },
    { if: { properties: { action: { enum: ['create_file', 'append'] } } }, then: { required: ['content'] } },
    { if: { properties: { action: { enum: ['search', 'replace', 'extract_lines'] } } }, then: { required: ['searchPattern'] } },
    { if: { properties: { action: { const: 'replace' } } }, then: { required: ['replaceWith'] } },
  ],
};

module.exports = { FILE_ACTIONS, fileArguments, fileInputSchema };
