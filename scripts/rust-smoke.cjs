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
  const child = spawn(bin, ['server', '--foreground'], {env, stdio: 'inherit'});
  const done = new Promise(resolve => child.once('exit', resolve));
  t.after(async () => {child.kill(); await done; await fs.rm(base, {recursive:true,force:true});});
  for(let i=0;i<100;i++) {
    const response = await fetch(url).catch(()=>null);
    if(response) {assert.equal(response.status,401);break;}
    await delay(50);
  }
  const headers = {Authorization:'Bearer '+env.MCP_AUTH_TOKEN};
  assert.equal((await fetch(url,{headers:{...headers,Origin:'https://example.org'}})).status,403);
  const endpoint='http://127.0.0.1:16218/mcp';
  const request=async(method,params,id,session,extra={})=>fetch(endpoint,{method:'POST',headers:{...headers,...(session?{'Mcp-Session-Id':session,'Mcp-Protocol-Version':'2025-11-25'}:{}),...extra,'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify({jsonrpc:'2.0',...(id===undefined?{}:{id}),method,params})});
  const init=await request('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'smoke',version:'1'}},1);
  assert.equal(init.status,200);
  const session=init.headers.get('mcp-session-id');
  assert.ok(session);
  assert.equal((await fetch(endpoint)).status,401);
  assert.equal((await request('tools/list',{},2)).status,400);
  assert.equal((await request('notifications/initialized',{},3,session)).status,400);
  assert.equal((await request('tools/list',{},4,session,{'Mcp-Protocol-Version':'invalid'})).status,400);
  assert.equal((await request('notifications/initialized',{},undefined,session)).status,202);
  const listing=await request('tools/list',{},2,session);
  assert.equal(listing.status,200);
  assert.deepEqual((await listing.json()).result.tools.map(t=>t.name),['file']);
  assert.equal((await fetch(endpoint,{method:'DELETE',headers:{...headers,'Mcp-Session-Id':session}})).status,204);
  assert.equal((await request('tools/list',{},5,session)).status,404);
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
  const task = await a.callTool('shell',{cwd:work,command:'sleep 10',run_in_background:true});
  const task_id = task.structuredContent.task_id;
  assert.equal((await a.callTool('shell',{action:'list'})).structuredContent.tasks[0].task_id,task_id);
  assert.equal((await a.callTool('shell',{action:'cancel',task_id})).structuredContent.status,'cancelled');
  const invalid = await a.callTool('shell',{cwd:work,command:'touch unwanted',result_selector:{mode:'line_range',start_line:3,end_line:2}});
  assert.equal(invalid.structuredContent.error_code,'INVALID_REQUEST');
  await assert.rejects(fs.stat(path.join(work,'unwanted')));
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
  assert.match((await run('mcptcl','auth','status')).stdout,/authentication: on/);
  const firstToken=(await run('mcptcl','auth','token')).stdout.trim();
  assert.ok(firstToken.length>=32);
  await run('mcptcl','auth','off');
  assert.match((await run('mcptcl','auth','status')).stdout,/authentication: off/);
  await run('mcptcl','auth','on');
  await run('mcptcl','auth','refresh');
  const nextToken=(await run('mcptcl','auth','token')).stdout.trim();
  assert.ok(nextToken!==firstToken);
  const sha=require('node:crypto').createHash('sha256').update(await fs.readFile(bin)).digest('hex');
  const upgrade=sum=>exec(path.join(root,'mcptcl'),['upgrade'],{env:{...process.env,TERMUX_MCP_UPGRADE_FILE:bin,TERMUX_MCP_UPGRADE_SHA256:sum}});
  await assert.rejects(upgrade('0'.repeat(64)));
  const previous=await secret(root);
  await upgrade(sha);
  assert.ok(previous.equals(await secret(root)));
  const busy = require('node:net').createServer();
  await new Promise((resolve,reject)=>busy.once('error',reject).listen(0,'127.0.0.1',resolve));
  try {
    const port = String(busy.address().port);
    await assert.rejects(exec(path.join(root,'start'),[],{
      env:{...process.env,MCP_PORT:port},timeout:15000,
    }), e=>e.code===1 && e.stderr.includes('127.0.0.1:'+port) && !e.stdout.includes('启动成功'));
    assert.ok(busy.listening);
  } finally {await new Promise(resolve=>busy.close(resolve));}
  const manage = (...args)=>run('mcptcl','server',...args);
  try {
    const started = (await run('start')).stdout;
    assert.match(started,/启动成功.*后台/);
    assert.ok(!started.includes(nextToken));
    const pid = started.match(/PID (\d+)/)[1];
    assert.match((await manage('status')).stdout,new RegExp('PID '+pid+'\\b'));
    assert.ok((await manage('start')).stdout.includes('PID '+pid+'）'));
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
  } finally {await manage('stop');}
  await assert.rejects(manage('status'), e=>e.code===1 && e.stdout.includes('未运行'));
  assert.match((await manage('stop')).stdout,/未运行/);
});

test('migrate legacy state without rewriting the source or copying unrelated files', async t=>{
  const base=await fs.mkdtemp(path.join(os.tmpdir(),'tm-migrate-'));
  t.after(()=>fs.rm(base,{recursive:true,force:true}));
  const source=path.join(base,'old'), dest=path.join(base,'new');
  const config=path.join(source,'config');
  await fs.mkdir(config,{recursive:true,mode:0o700});
  const write=(name,data)=>fs.writeFile(path.join(source,name),data,{mode:0o600});
  await write('installation.json',JSON.stringify({revision:'a'.repeat(40),port:6218}));
  await write('config/token',randomBytes(32).toString('hex')+'\n');
  await write('config/servers.json','{"servers":{}}');
  await write('config/custom','unrelated');
  await require('../src/mcptcl').main(['chmod','400',base],{root:source});
  const old=await fs.readFile(path.join(config,'security.json'));
  await exec(bin,['migrate',source,dest]);
  assert.ok(old.equals(await fs.readFile(path.join(config,'security.json'))));
  assert.ok((await fs.readFile(path.join(config,'token'))).equals(await fs.readFile(path.join(dest,'config/token'))));
  assert.deepEqual((await fs.readdir(path.join(dest,'config'))).sort(),['security.json','servers.json','token']);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dest,'config/security.json'))),JSON.parse(old));
  await assert.rejects(exec(bin,['migrate',source,dest]));
});

test('native client: streamable HTTP discovery, call exactly once and DELETE',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'tm-http-'));
  const config=path.join(dir,'servers.json');
  const requests=[];
  const server=require('node:http').createServer(async(req,res)=>{
    if(req.method==='DELETE'){requests.push('delete');res.writeHead(204).end();return;}
    let body='';for await(const chunk of req)body+=chunk;
    const {method,id}=JSON.parse(body);requests.push(method);
    if(method==='notifications/initialized'){res.writeHead(202).end();return;}
    if(method!=='initialize'&&req.headers['mcp-session-id']!=='fixture'){res.writeHead(400).end();return;}
    const results={initialize:{protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'test',version:'1'}},
      'tools/list':{tools:[{name:'ping',inputSchema:{type:'object'}}]},'tools/call':{content:[{type:'text',text:'pong'}]}};
    res.writeHead(200,{'content-type':'application/json','mcp-session-id':'fixture'});
    res.end(JSON.stringify({jsonrpc:'2.0',id,result:results[method]}));
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{server.close();await fs.rm(dir,{recursive:true,force:true});});
  await fs.writeFile(config,JSON.stringify({servers:{local:{url:`http://127.0.0.1:${server.address().port}/mcp`}}}));
  const options={env:{...process.env,MCP_SERVERS_FILE:config},timeout:10000};
  assert.equal((await exec(bin,['client','call','local::ping'],options)).stdout.trim(),'pong');
  assert.deepEqual(requests,['initialize','notifications/initialized','tools/list','tools/call','delete']);
});

test('stdio client routes the original stable public name to one initialized process',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'tm-stdio-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const config=path.join(dir,'servers.json');
  const script=`const input=require('node:readline').createInterface({input:process.stdin});
  let ready=false;
  input.on('line',line=>{const {id,method}=JSON.parse(line);
    if(method==='notifications/initialized'){ready=true;return;}
    const result=method==='initialize'?{protocolVersion:'2025-11-25'}:method==='tools/list'?{tools:[{name:'echo',inputSchema:{type:'object'}}]}:{content:[{type:'text',text:ready?'ok':'bad'}]};
    console.log(JSON.stringify({jsonrpc:'2.0',id,result}));});`;
  await fs.writeFile(config,JSON.stringify({servers:{local:{command:process.execPath,args:['-e',script]}}}));
  const name=require('../src/cli').publicToolName('local','echo');
  const options={env:{...process.env,MCP_SERVERS_FILE:config},timeout:10000};
  assert.equal((await exec(bin,['client','call',name],options)).stdout.trim(),'ok');
});
