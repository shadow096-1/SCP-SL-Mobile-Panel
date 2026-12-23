'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const { PlayerStore } = require('../players');
const { GameManager, trackMemory } = require('../game');
const plugins = require('../plugins');
const storage = require('../storage');
const id = '76561198000000001';
const login = `Player Alice (${id}@steam) connected with the IP: 127.0.0.1`;
async function temp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'panel-stability-'));
  t.after(() => fs.rm(dir, {recursive:true, force:true, maxRetries:5}));
  return dir;
}

test('a join during a manual query outranks an older empty response', async t => {
  const game = new GameManager(await temp(t));
  game.child = {pid:1};
  game.ready = true;
  game.queryWaitMs = 10;
  game.sendCommand = () => {};
  const query = game.players();
  game.append('List of players (0):\n' + login + '\n');
  const result = await query;
  assert.equal(result.confirmedEmpty, false);
  assert.equal(game.playerStore.online.length, 1);
  assert.equal(game.idleRestartTimer, null);
  await game.playerStore.writeQueue;
});

test('timeout, count mismatch and conflicting headers preserve the last valid roster', async t => {
  const store = new PlayerStore(await temp(t));
  await store.observe(['List of players (2):', '- Alice: '+id+'@steam [1]', '- Bob: 76561198000000002@steam [2]']);
  for (const lines of [[], ['List of players (2):', '- Alice: '+id+'@steam [1]'],
    ['List of players (0):','List of players (0):'], ['[Warning] unrelated online: 0']]) {
    assert.equal((await store.observe(lines)).complete, false);
    assert.equal(store.online.length, 2);
  }
});

test('unconfirmed empty server cannot trigger automatic shutdown', async t => {
  const game = new GameManager(await temp(t));
  game.child = {pid:1};
  game.ready = true;
  game.config.idleRestartMinutes = 1;
  game.idleSince = Date.now() - 61000;
  game.queryWaitMs = 2;
  const calls = [];
  game.sendCommand = cmd => calls.push(cmd);
  game.updateIdleRestart();
  await new Promise(resolve=>setTimeout(resolve,60));
  game.clearIdleRestartTimer();
  assert.deepEqual(calls, ['players']);
  assert.match(game.idleRestartError, /跳过/);
});

test('crash recovery requires opt-in, respects cancellation and limits repeated restarts', async t => {
  const game = new GameManager(await temp(t));
  game.scheduleRecovery(1,null);
  assert.equal(game.crashTimer,null);
  await game.configureIdleRestart(0,true);
  game.scheduleRecovery(0,null);
  assert.equal(game.crashTimer,null);
  game.scheduleRecovery(1,null);
  assert.ok(game.crashTimer);
  game.stop();
  assert.equal(game.crashTimer,null);
  game.scheduleRecovery(1,null);
  assert.equal(game.crashTimer,null);
  game.stopRequested=false;
  for (let i=0;i<2;i++) { game.scheduleRecovery(2,null); game.cancelRecovery(); }
  game.scheduleRecovery(2,null);
  assert.equal(game.crashTimer,null);
  assert.match(game.lastExit.error,/3 次/);
});

test('legacy import, pagination, repeat joins and playtime survive two restarts', async t => {
  const dir = await temp(t);
  const rows = Array.from({length:205}, (_, n) => ({steam64:String(76561198000000001n+BigInt(n)),
    updatedAt:'2026-01-01T00:00:00.000Z',name:n ? '玩家'+n : 'Alice',ip:'127.0.0.1'}));
  const file = path.join(dir,'players.json');
  const original = JSON.stringify({records:rows});
  await fs.writeFile(file,original);
  const store = new PlayerStore(dir);
  await store.init();
  assert.equal(store.view().known.length,100);
  assert.equal(store.view('',100).hasMore,true);
  assert.equal(store.view('',200).known.length,5);
  assert.equal(store.view('玩家204').known.length,1);
  await store.observeLogLine(login);
  assert.notEqual(store.records.get(id).updatedAt,rows[0].updatedAt);
  store.online[0].joinedAt -= 3600_000;
  await store.checkpoint();
  await store.checkpoint();
  await store.setPluginBadge(id,'测试徽章','green');
  await store.edit(id,{level:12});
  if (store.db) assert.equal(await fs.readFile(file,'utf8'),original);
  store.close();
  for (let i=0;i<2;i++) {
    const next = new PlayerStore(dir);
    await next.init();
    assert.equal(next.records.size,205);
    const user = next.view('测试徽章').known[0];
    assert.equal(user.level,12);
    assert.equal(user.badgeColor,'green');
    assert.ok(user.playSeconds>=3600 && user.playSeconds<3605);
    next.close();
  }
});

test('disabled uppercase DLLs and Chinese paths appear in file listings', async t => {
  const dir = await temp(t);
  const roots = { game:path.join(dir,'game'),labapi:path.join(dir,'labapi'),exiled:path.join(dir,'exiled') };
  const folder = path.join(roots.labapi,'7777','中文 插件');
  await fs.mkdir(folder,{recursive:true});
  await fs.writeFile(path.join(folder,'中文 文件.yml'),'enabled: true');
  const file = (await storage.listFiles(roots)).find(row=>row.name.endsWith('中文 文件.yml'));
  assert.equal((await storage.readFile(roots,file.id)).content,'enabled: true');
  const root = plugins.pluginRoot(roots,'labapi-port',7777);
  await fs.mkdir(root,{recursive:true});
  await fs.writeFile(path.join(root,'Demo.DLL'),'test');
  await plugins.setEnabled(roots,7777,'labapi-port','Demo.DLL',false);
  const item = (await plugins.list(roots,7777,dir)).find(row=>row.name==='Demo.DLL');
  assert.equal(item.enabled,false);
  await plugins.setEnabled(roots,7777,'labapi-port',item.name,true);
  assert.equal(await fs.readFile(path.join(root,'Demo.DLL'),'utf8'),'test');
});

test('retention skips unknown files and preserves each most recent backup', async t => {
  const dir = await temp(t);
  for (const [folder,files] of Object.entries({
    audit:['2024-01-01.jsonl','manual.txt'],
    'backups/key':['2024-01-01T00-00-00-000Z-aaaaaaaa.bak','2024-01-02T00-00-00-000Z-bbbbbbbb.bak'],
    'plugin-backups/exiled':['2024-01-01T00-00-00-000Z-aaaaaaaa-demo.dll','2024-01-02T00-00-00-000Z-aaaaaaaa-demo.dll','2024-01-02T00-00-00-000Z-aaaaaaaa-other.dll'],
    'panel-update-backups':['2024-01-01.jsonl']
  })) {
    await fs.mkdir(path.join(dir,folder),{recursive:true});
    for (const name of files) {
      const f = path.join(dir,folder,name);
      await fs.writeFile(f,'sample');
      await fs.utimes(f,1704300000,1704300000);
    }
  }
  assert.equal(await storage.prunePanelFiles(dir,[dir],{backupDays:0,auditDays:0}),0);
  assert.equal(await storage.prunePanelFiles(dir,[dir],{backupDays:10,auditDays:10}),3);
  assert.deepEqual(await fs.readdir(path.join(dir,'audit')),['manual.txt']);
  assert.equal((await fs.readdir(path.join(dir,'backups/key'))).length,1);
  assert.equal((await fs.readdir(path.join(dir,'plugin-backups/exiled'))).length,2);
  assert.equal((await fs.readdir(path.join(dir,'panel-update-backups'))).length,1);
});

test('memory history stays bounded and flags sustained growth only with enough samples', () => {
  let row;
  for (let i=0;i<100;i++) row=trackMemory(row,(1+i)*32*1048576,i*60_000);
  assert.equal(row.history.length,60);
  assert.ok(row.warning);
  assert.equal(trackMemory(row,100,200*60_000).warning,null);
});

test('switching server cancels retries and invalidates old plugin controls even on refresh failure', async () => {
  const vm = require('node:vm');
  const obj=()=>({children:[],events:{},value:'',hidden:false,addEventListener(k,f){this.events[k]=f},append(...args){this.children.push(...args)},replaceChildren(...args){this.children=args},querySelector(){return obj()},classList:{add(){},remove(){},toggle(){}}});
  const elements=Object.fromEntries([...(await fs.readFile(path.join(__dirname,'../public/index.html'),'utf8')).matchAll(/ id="([^"]+)"/g)].map(m=>[m[1],obj()]));
  const document={...obj(),getElementById:k=>elements[k],querySelectorAll:()=>[],createElement:obj};
  const window={...obj(),location:{origin:'http://localhost'}};
  const seen=[];let delayResolve;
  const fetch=async(url,opts)=>{
   const u=new URL(url,window.location.origin),p=u.pathname,id=u.searchParams.get('server');
   let data={};
   if(p==='/api/servers')data={servers:[{id:'main',port:7777,name:'正式'},{id:'test',port:7778,name:'测试'}]};
   if(p==='/api/files')data={files:[]};
   if(p==='/api/plugins')data={plugins:[{kind:'labapi-port',name:'Demo.dll',enabled:true,bytes:1024}]};
   if(p==='/api/plugins/upload'||p==='/api/plugins/toggle'){
     seen.push([p,id,u.searchParams.get('replace')]);if(seen.length===1)throw new TypeError('offline');
   }
   return {ok:true,json:async()=>data};
  };
  const ctx={window,document,URL,AbortSignal,fetch,TypeError,localStorage:{getItem(){},setItem(){}},setInterval(){},clearTimeout(){},setTimeout:(cb,ms)=>{if(ms===1200)delayResolve=cb},confirm:()=>true};
  vm.createContext(ctx);
  for(const p of ['public/app.js','public/manage.js'])vm.runInContext(await fs.readFile(path.join(__dirname,'..',p),'utf8'),ctx);
  window.panelUser={owner:true};
  await ctx.refreshServers();vm.runInContext("activeView='plugins'",ctx);await ctx.refreshPlugins();
  elements['plugin-file'].files=[{name:'Demo.dll',size:1024}];elements['plugin-kind'].value='labapi-port';
  const req=elements['plugin-upload-form'].events.submit({preventDefault(){},currentTarget:obj()});
  await new Promise(r=>setImmediate(r));
  await ctx.switchServer('test');
  delayResolve();await req;
  assert.deepEqual(seen,[['/api/plugins/upload','main','true']]);
  await new Promise(r=>setImmediate(r));
  const stale = elements['plugin-list'].children[0];
  assert.ok(stale);
  window.panelApi=async(url,options)=>{if(url==='/api/plugins')throw Error('temporary timeout');return ctx.api(url,options)};
  await ctx.switchServer('main');
  assert.equal(elements['plugin-list'].children.length,0);
  await stale.children[1].children[2].events.click();
  assert.equal(seen.length,1);
});
