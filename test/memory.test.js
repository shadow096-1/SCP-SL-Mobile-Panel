'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { GameAdminLogStore } = require('../storage');
const { GameManager, MemoryMonitor, ConsoleLineDecoder } = require('../game');
const { PlayerStore } = require('../players');

test('log scans share work, recover split lines, rotate files and bound cursor history', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'scp-memory-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = new GameAdminLogStore(root, {game: path.join(root, 'config')}, 7777);
  await fs.mkdir(store.folder, {recursive:true});
  const file = path.join(store.folder,'round.txt');
  const line = name => '2026-12-23 13:05:02.345 +08:00 | Remote Admin - Misc | Administrative | 测试管理员 (76561198000000001@steam) kicked player ' + name + '.\r\n';
  await fs.writeFile(file, line('甲') + line('乙').slice(0, 20));
  const a = store.scan();
  assert.equal(a, store.scan());
  await a;
  assert.equal(store.scanned.get('round.txt').next, Buffer.byteLength(line('甲')));
  await fs.appendFile(file, line('乙').slice(20));
  const found = await store.list();
  assert.equal(found.entries.length, 2);
  assert.equal(found.entries[0].actor, '测试管理员');
  await fs.writeFile(file, line('丙') + 'x'.repeat(500) + '\n' + line('丁'));
  assert.equal((await store.list()).entries.length,4);
  await fs.writeFile(file,line('戊'));
  assert.equal((await store.list()).entries.length,5);
  await fs.unlink(file);
  await Promise.all(Array.from({length:45}, (_,i)=>fs.writeFile(path.join(store.folder, i+'.log'),'ignored\n')));
  await store.scan();
  assert.equal(store.scanned.size,40);
  assert.equal(store.scanned.has('round.txt'),false);
});

test('one active save and one queued save preserve edits made during disk I/O', async () => {
  const p = new PlayerStore('.');
  const seen = [];
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  p.save = async () => {
    seen.push(p.records.get('76561198000000001').name);
    if (seen.length === 1) await blocked;
  };
  const update = n => p.observeLogLine('Nickname of 76561198000000001@steam is now Test'+n+'.');
  const first = update(0);
  await new Promise(resolve => setImmediate(resolve));
  const last = update(1);
  for (let i=2; i<=1000; i++) assert.equal(update(i),last);
  release();
  await Promise.all([first,last]);
  assert.deepEqual(seen,['Test0','Test1000']);
  p.save = async () => { throw new Error('disk error'); };
  await assert.rejects(update(1001), /disk error/);
  p.save = async () => { seen.push('recovered'); };
  await update(1002);
  assert.equal(seen.at(-1),'recovered');
});

test('process sampling groups descendants, isolates ports and discards restarted PID samples', async () => {
  const games = [{id:'main',name:'主服',config:{port:7777},child:{pid:100},started:1},
    {id:'test',name:'测试',config:{port:7778},child:{pid:200},started:1}];
  const registry = {entries:games, get:id=>games.find(game=>game.id===id)};
  let calls = 0;
  const monitor = new MemoryMonitor(async () => {
    calls++;
    return [[100,1,20],[101,100,600],[102,101,50],[200,1,30],[201,200,900],[500,1,800]]
      .map(([ProcessId,ParentProcessId,WorkingSetSize])=>({ProcessId,ParentProcessId,WorkingSetSize:String(WorkingSetSize)}));
  });
  assert.ok(monitor.snapshot(registry).panel.bytes>0);
  monitor.snapshot(registry);
  await monitor.pending;
  assert.deepEqual(monitor.snapshot(registry).games.map(game=>game.bytes),[670,930]);
  assert.equal(calls,1);
  games[0].started++;
  assert.equal(monitor.snapshot(registry).games[0].bytes,undefined);
  monitor.next=0;
  monitor.read = async () => { throw new Error('CIM unavailable'); };
  monitor.snapshot(registry);
  await monitor.pending;
  assert.equal(monitor.snapshot(registry).games[1].bytes,null);
});

test('console caps long lines, handles split UTF-8 and only sends requested updates', () => {
  const game = new GameManager('.');
  const decoder = new ConsoleLineDecoder();
  const data = Buffer.from('测试\n');
  assert.deepEqual(decoder.feed(data.subarray(0,1)),[]);
  assert.deepEqual(decoder.feed(data.subarray(1)),['测试\n']);
  decoder.feed(Buffer.alloc(1024*1024,65));
  assert.equal(decoder.pending.length,65536);
  game.append(decoder.flush()[0]);
  assert.equal(game.lines[0].text.length,4096);
  for(let i=0;i<900;i++) game.append('row '+i+'\n');
  assert.equal(game.lines.length,400);
  assert.equal(game.logs(0,80).lines.length,80);
  assert.equal(game.logs(0,1000).lines.length,200);
  assert.equal(game.logs(900,80).lines[0].text,'row 899');
  assert.equal(game.logs(901,80).lines.length,0);
});
