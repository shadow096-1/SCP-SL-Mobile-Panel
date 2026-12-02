'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const plugins = require('../plugins');

test('an 8 MB plugin upload can be retried without replacing the uploaded file', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scp-panel-plugin-upload-'));
  t.after(async () => { await fs.rm(dir, { recursive: true, force: true }); });
  const roots = { exiled: path.join(dir, 'EXILED', 'Configs'), game: path.join(dir, 'Game', 'config') };
  const bytes = Buffer.alloc(8 * 1024 * 1024);
  bytes.write('MZ');
  bytes.writeUInt32LE(128, 0x3c);
  bytes.write('PE\0\0', 128);

  const first = await plugins.upload(roots, dir, 7777, 'exiled', 'LargePlugin.dll', bytes);
  assert.equal(first.alreadyUploaded, undefined);
  const second = await plugins.upload(roots, dir, 7777, 'exiled', 'LargePlugin.dll', bytes);
  assert.equal(second.alreadyUploaded, true);
  assert.equal(second.backup, null);
  const saved = await fs.readFile(path.join(dir, 'EXILED', 'Plugins', 'LargePlugin.dll'));
  assert.ok(saved.equals(bytes));
});
