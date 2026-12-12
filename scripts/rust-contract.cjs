// Snapshot only public contracts. No user settings or credentials are read.
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { TOOLS } = require('../src/tools');
const { MANAGED_ACTIONS } = require('../src/managed-files');
const { gitTool, actions } = require('../src/git-actions');
const { testTool } = require('../src/test-tool');
const file = structuredClone(TOOLS.find(t => t.name === 'file'));
file.inputSchema.properties.action.enum = MANAGED_ACTIONS;
file.description = 'Path-scoped files. Access requires mcptcl chmod. Links are refused.';
const contract = { legacy: TOOLS, managed: [file, TOOLS[0], gitTool, testTool], actions };
const path = require('node:path').join(__dirname, '../crates/tools/contract.json');
const expected = JSON.stringify(contract, null, 2) + '\n';
if (process.argv.includes('--write')) fs.writeFileSync(path, expected, {flag: 'wx'});
else assert.equal(fs.readFileSync(path, 'utf8'), expected);
