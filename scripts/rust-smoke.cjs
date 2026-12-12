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

const exec = require('node:util').promisify(require('node:child_process').execFile);
test('native installation, offline copy, client, coding tools and rollback', {timeout: 90000}, async t=>{
  const base=await fs.mkdtemp(path.join(os.tmpdir(),'tm-installed-'));
  t.after(()=>fs.rm(base,{recursive:true,force:true}));
  const root=path.join(base,'primary'), copy=path.join(base,'copy'), work=path.join(base,'project');
  await fs.mkdir(work);
  const run=(cmd,...args)=>exec(path.join(root,cmd),args,{timeout:30000});
  await exec(bin,['install',root]);
  await assert.rejects(exec(bin,['install',root]));
  await run('mcptcl','install',copy,'second');
  const secret=async d=>fs.readFile(path.join(d,'config/token'));
  assert.ok(!(await secret(copy)).equals(await secret(root)));
  await fs.unlink(path.join(copy,'client'));
  await run('mcptcl','setup','second');
  await fs.access(path.join(copy,'client'));
  await fs.writeFile(path.join(copy,'keep'),'owned by user');
  await fs.writeFile(path.join(copy,'app','extra'),'unknown');
  await assert.rejects(run('mcptcl','uninstall','second'));
  await fs.unlink(path.join(copy,'app','extra'));
  await run('mcptcl','uninstall','second');
  assert.deepEqual(await fs.readdir(copy),['keep']);
  const sha=require('node:crypto').createHash('sha256').update(await fs.readFile(bin)).digest('hex');
  const upgrade=sum=>exec(path.join(root,'mcptcl'),['upgrade'],{env:{...process.env,TERMUX_MCP_UPGRADE_FILE:bin,TERMUX_MCP_UPGRADE_SHA256:sum}});
  await assert.rejects(upgrade('0'.repeat(64)));
  const previous=await secret(root);
  await upgrade(sha);
  assert.ok(previous.equals(await secret(root)));
  const server=spawn(path.join(root,'start'),[],{stdio:'inherit'});
  const done=new Promise(r=>server.once('exit',r));
  try {
    for(let i=0;i<100;i++) {if(await fetch('http://127.0.0.1:6218/sse').catch(()=>null))break;await delay(50);}
    const tools=JSON.parse((await run('client','list')).stdout);
    assert.equal(tools.length,1);
    await run('mcptcl','chmod','600',work);
    const call=async(tool,input)=>(await run('client','call',tool,JSON.stringify(input))).stdout.trim();
    const target=path.join(work,'text');
    await call(tools[0].function.name,{action:'create_file',target,content:'hello'});
    assert.equal(await call('termux::file',{action:'read_file',target}),'hello');
    await run('mcptcl','tools','preset','coding');
    await exec('git',['init','-q',work]);
    assert.match(await call('git',{action:'status',cwd:work}),/text/);
    await fs.writeFile(path.join(work,'simple.test.js'),"require('node:test')('ok',()=>{});");
    assert.match(await call('test',{cwd:work,runner:'node'}),/1 succeeded/);
    await fs.writeFile(path.join(work,'test_basic.py'),'import unittest\nclass Test(unittest.TestCase):\n def test_one(self): pass\n');
    assert.match(await call('test',{cwd:work,runner:'python'}),/1 succeeded/);
    await run('mcptcl','intercept','printf blocked*');
    await assert.rejects(call('shell',{cwd:work,command:'printf blocked'}));
    assert.equal(await call('shell',{cwd:work,command:'printf ok'}),'ok');
  } finally {server.kill();await done;}
});
