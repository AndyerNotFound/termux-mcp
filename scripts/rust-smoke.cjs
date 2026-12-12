const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { setTimeout: delay } = require('node:timers/promises');
const { connectServer } = require('../src/client-connection');
const bin = path.resolve('target/debug/termux-mcp');
const url = 'http://127.0.0.1:16218/sse';
async function fixture(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-native-'));
  const root = path.join(base, 'install');
  const work = path.join(base, 'work');
  await fs.mkdir(path.join(root, 'config'), {mode: 0o700, recursive: true});
  await fs.mkdir(work);
  const env = {...process.env, TERMUX_MCP_ROOT:root, MCP_AUTH_TOKEN:randomBytes(32).toString('hex'), MCP_PORT:'16218'};
  const child = spawn(bin, ['server'], {env, stdio: 'inherit'});
  const done = new Promise(resolve => child.once('exit', resolve));
  t.after(async () => {child.kill(); await done; await fs.rm(base, {recursive:true,force:true});});
  for(let i=0;i<100;i++) {
    const response = await fetch(url).catch(()=>null);
    if(response) {assert.equal(response.status,401);break;}
    await delay(50);
  }
  const headers = {Authorization:'Bearer '+env.MCP_AUTH_TOKEN};
  assert.equal((await fetch(url,{headers:{...headers,Origin:'https://example.org'}})).status,403);
  const a = await connectServer({url,headers});
  try {await runCases({root,work,a,env});} finally {await a.close();}
}
async function runCases({root,work,a}) {
  assert.deepEqual((await a.listTools()).map(t=>t.name),['file']);
  assert.equal((await a.callTool('shell',{command:'true'})).structuredContent.error_code,'TOOL_DISABLED');
  const target = path.join(work,'a');
  const file = (action,args={})=>a.callTool('file',{action,target,...args});
  assert.equal((await file('read_file')).isError,true);
  const admin = require('../src/mcptcl').main;
  await admin(['chmod','600',work],{root});
  assert.equal((await file('create_file',{content:'a'})).isError,false);
  await Promise.all(['b','c'].map(content=>file('append',{content})));
  assert.match((await file('read_file')).content[0].text,/^a(bc|cb)$/);
  await fs.symlink(target,path.join(work,'link'));
  assert.equal((await file('read_file',{target:path.join(work,'link')})).isError,true);
  await admin(['tools','preset','coding'],{root});
  assert.deepEqual((await a.listTools()).map(t=>t.name),['shell','git','test']);
  const r = await a.callTool('shell',{cwd:work,command:'printf "one\\ntwo\\n"'});
  assert.equal(r.isError,false,r.content[0].text);
  const replay={result_id:r.structuredContent.result_id,result_selector:{mode:'tail',lines:1}};
  assert.equal((await a.callTool('shell',replay)).content[0].text,'two');
  await admin(['chmod','400',work],{root});
  assert.equal((await a.callTool('shell',replay)).structuredContent.error_code,'RESULT_NOT_FOUND');
}
test('Node SDK to Rust server, managed mode', {timeout:30000}, fixture);
