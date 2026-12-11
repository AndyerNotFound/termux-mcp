module.exports = [{
  ignores: ['node_modules/**', 'coverage/**'],
}, {
  files: ['**/*.js', '.llm_mcp.js'],
  languageOptions: {
    ecmaVersion: 2022,
    sourceType: 'commonjs',
    globals: Object.fromEntries([
      'AbortController', 'AbortSignal', 'Buffer', 'Headers', 'Request', 'Response', 'URL',
      'TextDecoder', 'TextEncoder', 'ReadableStream', 'fetch', 'process', 'console',
      'setTimeout', 'clearTimeout', 'setImmediate', 'structuredClone', '__dirname',
    ].map(name => [name, 'readonly'])),
  },
  rules: {
    'no-undef': 'error',
    'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    'no-unreachable': 'error',
    'no-dupe-args': 'error',
    'no-dupe-keys': 'error',
    'no-constant-condition': ['error', { checkLoops: false }],
    'no-async-promise-executor': 'error',
    'eqeqeq': ['error', 'always'],
  },
}];
