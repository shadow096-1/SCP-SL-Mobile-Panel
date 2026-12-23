'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const net = require('node:net');
const { once } = require('node:events');
const { AccountStore } = require('../storage');

test('server selection isolates game config files and requires owner to add servers', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'scp-panel-multi-api-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const data = path.join(root, 'data');
  const gameRoot = path.join(root, 'config');
  const exe = path.join(root, 'LocalAdmin.exe');
  await fs.mkdir(data);
  await fs.writeFile(exe, 'test');
  for (const port of [7777, 7778]) {
    const folder = path.join(gameRoot, String(port));
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, 'config_gameplay.txt'), `server ${port}`);
  }
  const exiled = path.join(root, 'exiled');
  await fs.mkdir(exiled);
  await fs.writeFile(path.join(exiled, '7777-config.yml'), 'old: true');
  await fs.writeFile(path.join(exiled, '7778-config.yml'), 'test: true');
  const salt = crypto.randomBytes(32);
  await fs.writeFile(path.join(data, 'settings.json'), JSON.stringify({ salt: salt.toString('hex'),
    passwordHash: crypto.pbkdf2Sync('Owner123', salt, 310000, 32, 'sha256').toString('hex') }));
  const accounts = new AccountStore(data);
  await accounts.init(path.join(data, 'settings.json'));
  await accounts.create('Helper_1', 'Helper123', ['server.view']);
  const free = net.createServer();
  free.listen(0, '127.0.0.1');
  await once(free, 'listening');
  const port = free.address().port;
  await new Promise(resolve => free.close(resolve));
  const keys = ['SCP_PANEL_DATA_DIR', 'SCP_PANEL_GAME_ROOT', 'SCP_PANEL_EXILED_ROOT', 'SCP_PANEL_PORT', 'SCP_PANEL_BIND'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  Object.assign(process.env, { SCP_PANEL_DATA_DIR: data, SCP_PANEL_GAME_ROOT: gameRoot,
    SCP_PANEL_EXILED_ROOT: path.join(root, 'exiled'), SCP_PANEL_PORT: String(port), SCP_PANEL_BIND: '127.0.0.1' });
  let server;
  try {
    server = await require('../server').start();
    if (!server.listening) await once(server, 'listening');
    const base = `http://127.0.0.1:${port}`;
    const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'owner', password: 'Owner123' }) });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';', 1)[0];
    const staffLogin = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'Helper_1', password: 'Helper123' }) });
    const staffCookie = staffLogin.headers.get('set-cookie').split(';', 1)[0];
    assert.equal((await fetch(`${base}/api/servers`, { method: 'POST', headers: { cookie: staffCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: '越权', executable: exe, port: 7779 }) })).status, 403);
    const call = (url, options = {}) => fetch(base + url, { ...options, headers: { cookie,
      ...(options.body ? { 'content-type': 'application/json' } : {}), ...options.headers } });
    const created = await call('/api/servers', { method: 'POST', body: JSON.stringify({
      name: '测试服', executable: exe, port: 7778, playersCommand: 'players', consoleEncoding: 'auto',
    }) });
    assert.equal(created.status, 200);
    const id = (await created.json()).id;
    assert.ok(/^[a-f0-9]{12}$/.test(id));
    const mainStatus = await (await call('/api/game/status?server=main')).json();
    const testStatus = await (await call(`/api/game/status?server=${id}`)).json();
    assert.equal(mainStatus.config.port, 7777);
    assert.equal(testStatus.config.port, 7778);
    const panel = await (await call('/api/panel/version')).json();
    assert.equal(panel.servers.length, 2);
    assert.deepEqual(panel.retention, {backupDays:0, auditDays:0});
    const setRetention = days => call('/api/panel/retention', {method:'POST', body:JSON.stringify({backupDays:days,auditDays:0})});
    assert.equal((await setRetention(-1)).status,400);
    assert.equal((await setRetention(30)).status,200);
    assert.equal((await setRetention(0)).status,200);
    const stale = await call(`/api/plugins/toggle?server=${id}&targetPort=7777`, {method:'POST',
      body:JSON.stringify({kind:'labapi-port',name:'Example.dll',enabled:false})});
    assert.equal(stale.status,409);
    const fileFolder = path.join(root,'LabAPI','configs','7778','中文 插件');
    await fs.mkdir(fileFolder,{recursive:true});
    await fs.writeFile(path.join(fileFolder,'中文 文件.yml'),'value: 99');
    const download = await call(`/api/file/download?server=${id}&id=${encodeURIComponent('labapi:7778/中文 插件/中文 文件.yml')}`);
    assert.equal(download.status,200);
    assert.match(download.headers.get('content-disposition'), /filename\*=UTF-8/i);
    assert.equal(await download.text(),'value: 99');
    const listing = await (await call(`/api/files?server=${id}`)).json();
    assert.equal(listing.files.some(file => file.id === 'game:7778:config_gameplay.txt'), true);
    assert.equal(listing.files.some(file => file.id === 'game:7777:config_gameplay.txt'), false);
    assert.equal(listing.files.some(file => file.id === 'exiled:7778-config.yml'), true);
    assert.equal(listing.files.some(file => file.id === 'exiled:7777-config.yml'), false);
    assert.equal((await call(`/api/file?server=${id}&id=game%3A7777%3Aconfig_gameplay.txt`)).status, 403);
    assert.equal((await call(`/api/file?server=${id}&id=game%3A7778%3Aconfig_gameplay.txt`)).status, 200);
    assert.equal((await call('/api/game/status?server=missing')).status, 404);
  } finally {
    if (server) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
  }
});
