'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { ServerRegistry } = require('../game');

test('migrates the existing server and keeps new server data separate', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'scp-panel-servers-'));
  const registries = [];
  t.after(() => {
    for (const r of registries) for (const game of r.games.values()) game.playerStore.close();
    return fs.rm(root, { recursive: true, force: true });
  });
  const data = path.join(root, 'data');
  await fs.mkdir(data);
  await fs.writeFile(path.join(data, 'game-control.json'), JSON.stringify({ executable: '', port: 7777 }));
  await fs.writeFile(path.join(data, 'players.json'), JSON.stringify({ version: 1, records: [
    { steam64: '76561199169036816', name: '旧服玩家' },
  ] }));
  const roots = { game: path.join(root, 'game'), exiled: path.join(root, 'exiled'), labapi: path.join(root, 'labapi') };
  const registry = new ServerRegistry(data, roots);
  registries.push(registry);
  await registry.init();
  assert.equal(registry.get('main').playerStore.records.get('76561199169036816').name, '旧服玩家');
  const exe = path.join(root, 'LocalAdmin.exe');
  await fs.writeFile(exe, 'test executable');
  const second = await registry.create({ name: '15.0 测试服', executable: exe, port: 7778 });
  assert.equal(registry.get(second.id).playerStore.records.size, 0);
  assert.notEqual(registry.get(second.id).pendingFile, registry.get('main').pendingFile);
  assert.equal(registry.get(second.id).config.port, 7778);
  await assert.rejects(registry.configure('main', { executable: exe, port: 7778 }), { status: 409 });
  const reopened = new ServerRegistry(data, roots);
  registries.push(reopened);
  await reopened.init();
  assert.equal(reopened.get('main').playerStore.records.size, 1);
  assert.equal(reopened.get(second.id).config.port, 7778);
  assert.equal(reopened.entry(second.id).name, '15.0 测试服');
});

test('matches external LocalAdmin processes by game port', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'scp-panel-ports-'));
  const registries = [];
  t.after(() => {
    for (const r of registries) for (const game of r.games.values()) game.playerStore.close();
    return fs.rm(root, { recursive: true, force: true });
  });
  const registry = new ServerRegistry(root, { game: root, exiled: root, labapi: root });
  registries.push(registry);
  await registry.init();
  const game = registry.get('main');
  game.config.executable = path.join(root, 'LocalAdmin.exe');
  game.config.port = 7777;
  assert.equal(game.matchesExternal({ executable: game.config.executable, commandLine: `"${game.config.executable}" 7778` }), false);
  assert.equal(game.matchesExternal({ executable: game.config.executable, commandLine: `"${game.config.executable}" 7777` }), true);
});
