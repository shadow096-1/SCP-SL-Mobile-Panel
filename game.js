'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const storage = require('./storage');
const { HttpError } = storage;
const { PlayerStore } = require('./players');

const execFileAsync = promisify(execFile);
const CONSOLE_ENCODINGS = new Set(['auto', 'utf8', 'gb18030']);

// 进程扫描结果在所有游戏服实例间共享：同一时间最多运行一次 PowerShell，
// 否则多台手机 / 多个服务器轮询时会堆积大量 powershell.exe。
const processScan = { expires: 0, promise: null };

function encodeQqConsoleCommand(command) {
  const match = /^qqmsg[ \t]+(.+)$/i.exec(command);
  if (!match) return command;
  // LocalAdmin reads the panel's UTF-8 stdin as a Windows code page on some
  // servers. ASCII Base64 keeps the complete message intact across that pipe.
  return `qqmsg64 ${Buffer.from(match[1], 'utf8').toString('base64')}`;
}

class ConsoleLineDecoder {
  constructor(encoding = 'auto') {
    this.encoding = encoding;
    this.pending = Buffer.alloc(0);
    this.utf8 = new TextDecoder('utf-8', { fatal: true });
    this.gb18030 = new TextDecoder('gb18030');
  }

  decode(line) {
    if (this.encoding === 'gb18030') return this.gb18030.decode(line);
    if (this.encoding === 'utf8') return new TextDecoder('utf-8').decode(line);
    try { return this.utf8.decode(line); }
    catch { return this.gb18030.decode(line); }
  }

  feed(chunk) {
    this.pending = Buffer.concat([this.pending, chunk]);
    const lines = [];
    let start = 0;
    for (let i = 0; i < this.pending.length; i++) {
      if (this.pending[i] !== 10 && this.pending[i] !== 13) continue;
      if (i > start) lines.push(this.decode(this.pending.subarray(start, i)) + '\n');
      start = i + 1;
    }
    // A short tail should not pin the input buffer between log bursts.
    this.pending = Buffer.from(this.pending.subarray(Math.max(start, this.pending.length - 65536)));
    return lines;
  }

  flush() {
    if (!this.pending.length) return [];
    const line = this.decode(this.pending) + '\n';
    this.pending = Buffer.alloc(0);
    return [line];
  }
}

class GameManager {
  constructor(dataDir, roots = null) {
    this.dataDir = dataDir;
    this.roots = roots;
    this.pendingFile = path.join(dataDir, 'pending-player-edits.json');
    this.pendingEdits = [];
    this.pendingError = null;
    this.pendingLock = Promise.resolve();
    this.finishing = false;
    this.pendingScheduleSent = false;
    this.pendingExitRequested = false;
    this.restartAfterPending = false;
    this.applyAfterExit = false;
    this.configFile = path.join(dataDir, 'game-control.json');
    this.config = { executable: '', port: 7777, playersCommand: 'players', consoleEncoding: 'auto', idleRestartMinutes: 1440,
      idleRestartCustomized: false, recoverCrash: false };
    this.child = null;
    this.started = 0;
    this.ready = false;
    this.lines = [];
    this.sequence = 0;
    this.pending = '';
    this.starting = false;
    this.cpuSample = null;
    this.playerStore = new PlayerStore(dataDir);
    this.playerQuery = null;
    this.queryWaitMs = 1700;
    this.verifyingIdle = false;
    this.crashTimer = null;
    this.crashTimes = [];
    this.stopRequested = false;
    this.lastExit = null;
    this.idleSince = null;
    this.idleRestartTimer = null;
    this.idleRestartTriggered = false;
    this.idleRestartError = null;
  }

  async init() {
    await this.playerStore.init();
    try {
      const saved = JSON.parse(await fs.readFile(this.configFile, 'utf8'));
      if (typeof saved.executable === 'string' && Number.isInteger(saved.port)) {
        this.config = { executable: saved.executable, port: saved.port, recoverCrash: saved.recoverCrash === true,
          playersCommand: typeof saved.playersCommand === 'string' && /^[A-Za-z0-9_ ]{1,80}$/.test(saved.playersCommand) ? saved.playersCommand : 'players',
          consoleEncoding: CONSOLE_ENCODINGS.has(saved.consoleEncoding) ? saved.consoleEncoding : 'auto',
          idleRestartMinutes: Number.isInteger(saved.idleRestartMinutes) && saved.idleRestartMinutes >= 0 && saved.idleRestartMinutes <= 1440
            ? (saved.idleRestartMinutes === 30 && saved.idleRestartCustomized !== true ? 1440 : saved.idleRestartMinutes) : 1440,
          idleRestartCustomized: saved.idleRestartCustomized === true };
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    try {
      const saved = JSON.parse(await fs.readFile(this.pendingFile, 'utf8'));
      if (!Array.isArray(saved.items) || saved.items.length > 500 || saved.items.some(item =>
        !Number.isInteger(item.port) || item.port < 1 || item.port > 65535 ||
        !['level', 'badge'].includes(item.kind) || !/^7656119\d{10}$/.test(item.steam64 || ''))) {
        throw new Error('待生效玩家修改文件格式无效');
      }
      this.pendingEdits = saved.items;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.pendingError = `无法读取待生效修改：${error.message}`;
        this.pendingEdits = null;
      }
    }
  }

  pendingFor(kind, steam64) {
    return this.pendingEdits?.find(item => item.port === this.config.port && item.kind === kind && item.steam64 === steam64) || null;
  }

  pendingStatus() {
    return { count: this.pendingEdits?.filter(item => item.port === this.config.port).length || 0,
      scheduled: this.pendingScheduleSent, error: this.pendingError };
  }

  async pendingTask(action) {
    const job = this.pendingLock.catch(() => {}).then(action);
    this.pendingLock = job.catch(() => {});
    return job;
  }

  async savePending() {
    await fs.mkdir(this.dataDir, { recursive: true });
    const temp = `${this.pendingFile}.${process.pid}.tmp`;
    await fs.writeFile(temp, JSON.stringify({ version: 1, items: this.pendingEdits }, null, 2), { mode: 0o600 });
    try { await fs.rename(temp, this.pendingFile); }
    catch (error) {
      if (!['EEXIST', 'EPERM'].includes(error.code)) throw error;
      await fs.copyFile(temp, this.pendingFile);
      await fs.rm(temp, { force: true });
    }
  }

  schedulePendingRestart() {
    if (!this.child || !this.ready || this.pendingScheduleSent || !this.pendingStatus().count) return;
    try { this.sendCommand('stopnextround'); }
    catch (error) {
      this.pendingError = `修改已保存，但安排回合结束重启失败：${error.message}`;
      this.append(`[面板] ${this.pendingError}\n`);
      return;
    }
    this.pendingScheduleSent = true;
    this.restartAfterPending = true;
    this.append('[面板] 玩家修改已排队；本回合结束时将停止游戏、写入修改并重新启动。\n');
  }

  async queuePlayerEdit(kind, steam64, value) {
    if (!this.roots) throw new HttpError(503, '面板未配置游戏文件目录');
    if (!this.child) throw new HttpError(409, '请先由面板启动游戏服务');
    if (kind === 'level') {
      storage.validatePlayerLevel(steam64, value.level);
      await storage.getPlayerLevel(this.roots, this.config.port, steam64);
    } else if (kind === 'badge') {
      value = { name: storage.validatePlayerBadge(steam64, value.name, value.color), color: value.color };
      await storage.getPlayerBadge(this.roots, this.config.port, steam64);
    } else throw new HttpError(400, '玩家修改类型无效');
    return this.pendingTask(async () => {
      if (!this.pendingEdits) throw new HttpError(503, this.pendingError || '待生效修改文件无法读取');
      const item = { kind, port: this.config.port, steam64, ...value, queuedAt: new Date().toISOString() };
      const index = this.pendingEdits.findIndex(row => row.kind === kind && row.port === item.port && row.steam64 === steam64);
      const previous = index >= 0 ? this.pendingEdits[index] : null;
      if (index >= 0) this.pendingEdits[index] = item;
      else {
        if (this.pendingEdits.length >= 500) throw new HttpError(409, '待生效修改已满');
        this.pendingEdits.push(item);
      }
      try { await this.savePending(); }
      catch (error) {
        if (index >= 0) this.pendingEdits[index] = previous;
        else this.pendingEdits.pop();
        throw error;
      }
      this.pendingError = null;
      this.schedulePendingRestart();
      return { ...item, pending: true, scheduled: this.pendingScheduleSent };
    });
  }

  async applyPending() {
    if (!this.roots || !this.pendingEdits?.length || this.child) return;
    await this.pendingTask(async () => {
      if (this.child) return;
      const failures = [];
      for (const item of [...this.pendingEdits]) {
        if (item.port !== this.config.port) continue;
        try {
          if (item.kind === 'level') {
            const current = await storage.getPlayerLevel(this.roots, item.port, item.steam64);
            await storage.setPlayerLevel(this.roots, this.dataDir, item.port, item.steam64, item.level, current.revision);
            if (this.playerStore.records.has(item.steam64)) await this.playerStore.edit(item.steam64, { level: item.level });
          } else {
            const current = await storage.getPlayerBadge(this.roots, item.port, item.steam64);
            await storage.setPlayerBadge(this.roots, this.dataDir, item.port, item.steam64, item.name, item.color, current.revision);
            if (this.playerStore.records.has(item.steam64)) await this.playerStore.setPluginBadge(item.steam64, item.name, item.color);
          }
          const index = this.pendingEdits.indexOf(item);
          this.pendingEdits.splice(index, 1);
          try { await this.savePending(); }
          catch (error) { this.pendingEdits.splice(index, 0, item); throw error; }
          this.append(`[面板] 已应用 ${item.steam64} 的${item.kind === 'level' ? '等级' : '标签'}修改。\n`);
        } catch (error) {
          failures.push(`${item.steam64} ${item.kind}: ${error.message}`);
        }
      }
      this.pendingError = failures.length ? `部分玩家修改未生效：${failures.join('；').slice(0, 500)}` : null;
      if (this.pendingError) this.append(`[面板] ${this.pendingError}\n`);
    });
  }

  async configure(executable, port, playersCommand = 'players', consoleEncoding = 'auto') {
    if (this.child || this.starting || this.crashTimer || this.finishing) throw new HttpError(409, '请先停止由面板管理的游戏服务');
    if (typeof executable !== 'string' || !path.isAbsolute(executable) || path.basename(executable).toLowerCase() !== 'localadmin.exe') {
      throw new HttpError(400, '请输入服务器上 LocalAdmin.exe 的完整路径');
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, '游戏端口无效');
    if (typeof playersCommand !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_ ]{0,79}$/.test(playersCommand.trim())) throw new HttpError(400, '玩家查询命令无效');
    if (!CONSOLE_ENCODINGS.has(consoleEncoding)) throw new HttpError(400, '控制台文字编码无效');
    const info = await fs.stat(executable).catch(() => null);
    if (!info?.isFile()) throw new HttpError(400, '服务器上找不到 LocalAdmin.exe');
    await fs.mkdir(this.dataDir, { recursive: true });
    this.config = { executable: path.resolve(executable), port, recoverCrash: this.config.recoverCrash, playersCommand: playersCommand.trim(), consoleEncoding,
      idleRestartMinutes: this.config.idleRestartMinutes, idleRestartCustomized: this.config.idleRestartCustomized };
    await fs.writeFile(this.configFile, JSON.stringify(this.config, null, 2), { mode: 0o600 });
    return this.config;
  }

  async configureIdleRestart(minutes, recoverCrash = this.config.recoverCrash) {
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1440) {
      throw new HttpError(400, '无人自动重启时长必须是 0 到 1440 分钟的整数');
    }
    if (typeof recoverCrash !== 'boolean') throw new HttpError(400, '异常重启设置无效');
    const next = { ...this.config, idleRestartMinutes: minutes, idleRestartCustomized: true, recoverCrash };
    await fs.writeFile(this.configFile, JSON.stringify(next, null, 2), { mode: 0o600 });
    this.config = next;
    if (!recoverCrash) this.cancelRecovery();
    this.idleRestartError = null;
    this.clearIdleRestartTimer();
    this.idleSince = null;
    this.updateIdleRestart();
    return { minutes };
  }

  cancelRecovery() {
    if (this.crashTimer) clearTimeout(this.crashTimer);
    this.crashTimer = null;
    if (this.lastExit) this.lastExit.retry = null;
  }

  scheduleRecovery(code, signal) {
    if (this.stopRequested || (!signal && code === 0)) return;
    const now = Date.now();
    this.lastExit = { at: now, code, signal, retry: null };
    if (!this.config.recoverCrash || this.crashTimer) return;
    this.crashTimes = this.crashTimes.filter(time => now - time < 600_000);
    if (this.crashTimes.length >= 3) {
      this.lastExit.error = '10 分钟内已尝试恢复 3 次，请检查控制台后手动启动。';
      return;
    }
    this.crashTimes.push(now);
    this.lastExit.retry = now + 30_000;
    this.crashTimer = setTimeout(() => {
      this.crashTimer = null;
      this.lastExit.retry = null;
      if (this.child || this.starting || this.stopRequested || !this.config.recoverCrash) return;
      this.start().catch(error => {
        if (this.lastExit) this.lastExit.error = error.message;
        this.append(`[面板] 异常退出后恢复失败：${error.message}\n`);
      });
    }, 30_000);
    this.crashTimer.unref?.();
  }

  clearIdleRestartTimer() {
    if (this.idleRestartTimer) clearTimeout(this.idleRestartTimer);
    this.idleRestartTimer = null;
  }

  updateIdleRestart() {
    if (this.playerStore.online.length) {
      this.clearIdleRestartTimer();
      this.idleSince = null;
      this.idleRestartTriggered = false;
      this.idleRestartError = null;
      return;
    }
    if (!this.child || !this.ready || !this.config.idleRestartMinutes) {
      this.clearIdleRestartTimer();
      this.idleSince = null;
      return;
    }
    if (this.idleRestartTriggered || this.idleRestartTimer || this.verifyingIdle) return;
    this.idleSince ||= Date.now();
    const delay = Math.max(1, this.idleSince + this.config.idleRestartMinutes * 60_000 - Date.now());
    this.idleRestartTimer = setTimeout(async () => {
      this.idleRestartTimer = null;
      if (!this.child || !this.ready || this.playerStore.online.length || this.idleRestartTriggered) {
        this.updateIdleRestart();
        return;
      }
      const child = this.child, since = this.idleSince, generation = this.playerStore.generation;
      this.verifyingIdle = true;
      let empty = false;
      try {
        if (!this.playerQuery) empty = (await this.players()).confirmedEmpty;
      } catch { /* Fail closed when LocalAdmin cannot be queried. */ }
      finally { this.verifyingIdle = false; }
      if (child !== this.child || !this.ready || since !== this.idleSince || !this.config.idleRestartMinutes ||
          this.playerStore.generation !== generation || this.playerStore.online.length || !empty) {
        if (child === this.child && !empty && this.ready && !this.playerStore.online.length) {
          this.idleRestartError = '未能确认无人在线，已跳过重启并重新计时。';
          this.idleSince = null;
        }
        this.updateIdleRestart();
        return;
      }
      this.idleRestartError = null;
      this.idleRestartTriggered = true;
      this.restartAfterPending = true;
      try {
        this.sendCommand('exit');
        this.ready = false;
        this.clearIdleRestartTimer();
        const duration = this.config.idleRestartMinutes === 1440 ? '1 天' : `${this.config.idleRestartMinutes} 分钟`;
        this.append(`[面板] 已连续 ${duration} 无人在线，正在完整重启游戏服务器。\n`);
      } catch (error) {
        this.restartAfterPending = false;
        this.idleRestartError = `无人自动重启失败：${error.message}`;
        this.append(`[面板] ${this.idleRestartError}\n`);
      }
    }, delay);
    this.idleRestartTimer.unref?.();
  }

  async externalProcesses() {
    if (process.platform !== 'win32') return [];
    if (!processScan.promise || Date.now() >= processScan.expires) {
      processScan.expires = Infinity;
      const scan = this.scanProcesses();
      processScan.promise = scan;
      const settle = () => { if (processScan.promise === scan) processScan.expires = Date.now() + 12000; };
      scan.then(settle, settle);
    }
    const all = await processScan.promise;
    const managed = this.managedPids?.() || new Set();
    return all.filter(item => item.pid !== this.child?.pid && !managed.has(item.pid))
      .filter(item => this.matchesExternal(item));
  }

  async scanProcesses() {
    try {
      const run = script => execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        windowsHide: true, timeout: 7000, maxBuffer: 256 * 1024,
      });
      let stdout;
      try {
        ({ stdout } = await run("Get-CimInstance Win32_Process -Filter \"Name='LocalAdmin.exe'\" -ErrorAction Stop | Select-Object ProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress"));
      } catch {
        ({ stdout } = await run("Get-Process -Name LocalAdmin -ErrorAction SilentlyContinue | Select-Object @{Name='ProcessId';Expression={$_.Id}},@{Name='ExecutablePath';Expression={$_.Path}} | ConvertTo-Json -Compress"));
      }
      const raw = stdout.trim() ? JSON.parse(stdout.trim()) : [];
      return (Array.isArray(raw) ? raw : [raw]).filter(Boolean).map(item => ({
        pid: Number(item.ProcessId), executable: item.ExecutablePath || '', commandLine: item.CommandLine || '',
      }));
    } catch (error) {
      try {
        const { stdout } = await execFileAsync('tasklist.exe', ['/FI', 'IMAGENAME eq LocalAdmin.exe', '/FO', 'CSV', '/NH'], {
          windowsHide: true, timeout: 7000, maxBuffer: 256 * 1024,
        });
        return stdout.split(/\r?\n/).map(line => /^"LocalAdmin\.exe","(\d+)"/i.exec(line.trim())).filter(Boolean)
          .map(match => ({ pid: Number(match[1]), executable: '', commandLine: '' }));
      } catch {
        throw new HttpError(503, `无法检查现有 LocalAdmin 进程：${error.message}`);
      }
    }
  }

  matchesExternal(item) {
    const command = String(item.commandLine || '');
    const commandPort = /LocalAdmin\.exe"?\s+(\d{1,5})(?:\s|$)/i.exec(command)?.[1];
    if (commandPort) return Number(commandPort) === this.config.port;
    if (this.config.executable && item.executable) {
      return path.resolve(item.executable).toLowerCase() === path.resolve(this.config.executable).toLowerCase();
    }
    // When Windows hides process command lines, stay conservative about a
    // possible port conflict rather than launching a second LocalAdmin.
    return true;
  }

  append(chunk) {
    this.pending += String(chunk).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\r/g, '\n');
    const parts = this.pending.split('\n');
    this.pending = parts.pop().slice(-4096);
    for (const part of parts) {
      if (!part.trim()) continue;
      const line = part.length > 4096 || chunk.length > 4096
        ? Buffer.from(part.slice(0, 4096), 'utf16le').toString('utf16le') : part;
      this.lines.push({ sequence: ++this.sequence, time: new Date().toISOString(), text: line });
      if (/waiting for players/i.test(line)) {
        this.ready = true;
        this.schedulePendingRestart();
      }
      if (/Game process exited and has been killed/i.test(line)) {
        this.ready = false;
        this.playerStore.clearOnline();
      }
      if (this.pendingScheduleSent && !this.pendingExitRequested && /Game process exited and has been killed/i.test(line)) {
        this.pendingExitRequested = true;
        try { this.sendCommand('exit'); } catch (error) { this.pendingError = error.message; }
      }
      let write;
      try { write = this.playerStore.observeLogLine(line); }
      catch (error) {
        this.playerStore.generation++;
        this.playerStore.error = `读取玩家记录失败：${error.message}`;
      }
      if (write && write !== this.observedWrite) {
        this.observedWrite = write;
        write.catch(error => { this.playerStore.error = `保存玩家记录失败：${error.message}`; });
      }
      this.updateIdleRestart();
    }
    if (this.lines.length > 400) this.lines.splice(0, this.lines.length - 400);
  }

  async start(preserveIdleRestart = false) {
    if (this.starting || this.finishing) throw new HttpError(409, '游戏服务正在启动或保存修改');
    this.cancelRecovery();
    this.starting = true;
    try { return await this.launch(preserveIdleRestart); }
    finally { this.starting = false; }
  }

  async launch(preserveIdleRestart) {
    if (this.child) throw new HttpError(409, '游戏服务已由面板启动');
    if (!this.config.executable) throw new HttpError(400, '请先设置 LocalAdmin.exe 路径');
    processScan.expires = 0;
    const external = await this.externalProcesses();
    if (external.length) throw new HttpError(409, '检测到已运行的 LocalAdmin。请先在原窗口正常关闭它，再从面板启动');
    await this.applyPending();
    const info = await fs.stat(this.config.executable).catch(() => null);
    if (!info?.isFile()) throw new HttpError(400, 'LocalAdmin.exe 路径已失效');
    const child = spawn(this.config.executable, [String(this.config.port), '--noSetCursor', '--noTerminalTitle', '--disableTrueColor'], {
      cwd: path.dirname(this.config.executable), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.stopRequested = false;
    this.child = child;
    this.started = Date.now();
    this.ready = false;
    this.clearIdleRestartTimer();
    this.idleSince = null;
    this.idleRestartTriggered = preserveIdleRestart;
    this.idleRestartError = null;
    this.pendingScheduleSent = false;
    this.pendingExitRequested = false;
    this.pending = '';
    this.lastExit = null;
    this.append(`[面板] 正在启动 LocalAdmin.exe，游戏端口 ${this.config.port}\n`);
    const stdoutDecoder = new ConsoleLineDecoder(this.config.consoleEncoding);
    const stderrDecoder = new ConsoleLineDecoder(this.config.consoleEncoding);
    child.stdout.on('data', data => stdoutDecoder.feed(data).forEach(line => this.append(line)));
    child.stderr.on('data', data => stderrDecoder.feed(data).forEach(line => this.append(line)));
    // 没有这些监听时，游戏进程刚退出就写命令会触发 EPIPE 并让整个面板崩溃。
    child.on('error', error => this.append(`[面板] LocalAdmin 进程错误：${error.message}\n`));
    child.stdin.on('error', error => this.append(`[面板] 向 LocalAdmin 发送命令失败：${error.message}\n`));
    child.stdout.on('error', () => {});
    child.stderr.on('error', () => {});
    child.once('close', (code, signal) => {
      if (this.child !== child) return;
      stdoutDecoder.flush().forEach(line => this.append(line));
      stderrDecoder.flush().forEach(line => this.append(line));
      this.append(`[面板] LocalAdmin 已退出（代码 ${code ?? '无'}，信号 ${signal ?? '无'}）\n`);
      if (this.child === child) this.child = null;
      this.ready = false;
      this.clearIdleRestartTimer();
      this.idleSince = null;
      processScan.expires = 0;
      this.playerStore.clearOnline();
      const shouldRestart = this.restartAfterPending;
      const preserveIdleRestart = this.idleRestartTriggered;
      const shouldApply = shouldRestart || this.applyAfterExit;
      this.restartAfterPending = false;
      this.applyAfterExit = false;
      this.pendingScheduleSent = false;
      this.pendingExitRequested = false;
      if (!shouldApply) this.scheduleRecovery(code, signal);
      if (shouldApply && this.pendingStatus().count) {
        this.finishing = true;
        this.applyPending().finally(() => { this.finishing = false; }).then(async () => {
          if (shouldRestart) await this.start(preserveIdleRestart);
        }).catch(error => {
          this.pendingError = `自动应用或重启失败：${error.message}`;
          this.append(`[面板] ${this.pendingError}\n`);
        });
      } else if (shouldRestart) {
        this.start(preserveIdleRestart).catch(error => {
          this.pendingError = `自动重启失败：${error.message}`;
          this.append(`[面板] ${this.pendingError}\n`);
        });
      }
    });
    try {
      await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    } catch (error) {
      if (this.child === child) this.child = null;
      throw new HttpError(500, `LocalAdmin 启动失败：${error.message}`);
    }
    return { started: true, pid: child.pid };
  }

  sendCommand(command) {
    if (!this.child || !this.child.stdin.writable) throw new HttpError(409, '请先从面板启动游戏服务');
    this.child.stdin.write(encodeQqConsoleCommand(command) + '\n');
    if (/^exit$/i.test(command.trim())) this.stopRequested = true;
  }

  restart() {
    this.clearIdleRestartTimer();
    this.idleSince = null;
    if (this.pendingStatus().count) {
      this.sendCommand('exit');
      this.restartAfterPending = true;
      this.pendingScheduleSent = false;
      this.ready = false;
      this.append('[面板] 正在重启游戏，以应用待生效的玩家修改。\n');
      return { accepted: true, applyingPending: true };
    }
    this.sendCommand('restart');
    this.ready = false;
    this.append('[面板] 已发送 LocalAdmin 重启命令\n');
    this.playerStore.clearOnline();
    return { accepted: true };
  }

  stop() {
    if (this.crashTimer && !this.child) {
      this.cancelRecovery();
      this.stopRequested = true;
      this.lastExit = null;
      return { accepted: true };
    }
    this.sendCommand('exit');
    this.restartAfterPending = false;
    this.pendingScheduleSent = false;
    this.applyAfterExit = Boolean(this.pendingStatus().count);
    this.ready = false;
    this.clearIdleRestartTimer();
    this.idleSince = null;
    this.idleRestartTriggered = false;
    this.append('[面板] 已发送 LocalAdmin 关闭命令\n');
    return { accepted: true };
  }

  async players() {
    if (this.playerQuery) return this.playerQuery;
    this.playerQuery = (async () => {
      const before = this.sequence, generation = this.playerStore.generation, child = this.child;
      this.sendCommand(this.config.playersCommand);
      await new Promise(resolve => setTimeout(resolve, this.queryWaitMs));
      const lines = this.lines.filter(line => line.sequence > before).map(line => line.text);
      const fresh = () => child === this.child && generation === this.playerStore.generation;
      let snapshot;
      if (fresh() && this.sequence - before <= this.lines.length) snapshot = await this.playerStore.observe(lines);
      else this.playerStore.error = '查询期间名单发生变化或输出过多，已保留实时记录。';
      this.updateIdleRestart();
      const confirmedEmpty = !!(fresh() && snapshot?.complete && !snapshot.players.length && !this.playerStore.online.length);
      return { lines, confirmedEmpty, ...this.playerStore.view() };
    })();
    try { return await this.playerQuery; }
    finally { this.playerQuery = null; }
  }

  playerStatus(search = '', offset = 0) { return this.playerStore.view(search, offset); }

  logs(after = 0, limit = 200) {
    if (after > this.sequence) after = 0;
    const count = Math.min(200, Math.max(1, Math.trunc(limit) || 200));
    return { lines: this.lines.slice(-count).filter(line => line.sequence > after), latest: this.sequence };
  }

  async status() {
    let external = [];
    let discoveryError = null;
    if (!this.child) {
      try { external = await this.externalProcesses(); }
      catch (error) { discoveryError = error.message; }
    }
    const ticks = os.cpus().reduce((sum, cpu) => {
      const values = Object.values(cpu.times);
      return { total: sum.total + values.reduce((a, b) => a + b, 0), idle: sum.idle + cpu.times.idle };
    }, { total: 0, idle: 0 });
    let cpuPercent = null;
    if (this.cpuSample) {
      const total = ticks.total - this.cpuSample.total;
      if (total > 0) cpuPercent = Math.round(100 * (1 - (ticks.idle - this.cpuSample.idle) / total));
    }
    this.cpuSample = ticks;
    return {
      config: this.config,
      lastExit: this.lastExit,
      starting: this.starting || this.finishing,
      mode: this.child ? 'managed' : external.length ? 'external' : 'stopped',
      ready: this.ready,
      pid: this.child?.pid || external[0]?.pid || null,
      uptimeSeconds: this.child ? Math.floor((Date.now() - this.started) / 1000) : null,
      external,
      discoveryError,
      machine: { cpuPercent, memoryTotal: os.totalmem(), memoryFree: os.freemem() },
      latest: this.sequence,
      pendingEdits: this.pendingStatus(),
      idleRestart: { since: this.idleSince ? new Date(this.idleSince).toISOString() : null,
        nextAt: this.idleSince && this.idleRestartTimer ? new Date(this.idleSince + this.config.idleRestartMinutes * 60_000).toISOString() : null,
        triggered: this.idleRestartTriggered, error: this.idleRestartError },
    };
  }
}

// One Windows snapshot for all managed instances. Only aggregate working
// sets leave this function. No process names, paths or command lines.
async function readWorkingSets() {
  if (process.platform !== 'win32') throw new Error('Windows required');
  const script = "Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,WorkingSetSize -ErrorAction Stop | Select-Object ProcessId,ParentProcessId,WorkingSetSize | ConvertTo-Json -Compress";
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { windowsHide: true, timeout: 7000, maxBuffer: 1024 * 1024 });
  const rows = JSON.parse(stdout.trim());
  return Array.isArray(rows) ? rows : [rows];
}

function processTreeBytes(rows, roots) {
  const rootSet = new Set(roots);
  const bytes = new Map();
  const children = new Map();
  for (const row of rows) {
    const pid = Number(row.ProcessId), parent = Number(row.ParentProcessId);
    if (!pid || bytes.has(pid)) continue;
    bytes.set(pid, row.WorkingSetSize == null ? NaN : Number(row.WorkingSetSize));
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(pid);
  }
  const totals = new Map();
  for (const root of rootSet) {
    if (!bytes.has(root)) continue;
    const seen = new Set([root]);
    let sum = 0;
    for (const pid of seen) {
      sum += bytes.get(pid);
      for (const child of children.get(pid) || []) if (!rootSet.has(child)) seen.add(child);
    }
    if (Number.isSafeInteger(sum) && sum > 0) totals.set(root, sum);
  }
  return totals;
}

function trackMemory(old, bytes, now) {
  const history = (old?.history || []).filter(row => row.at > now - 3600_000);
  if (bytes !== null && (!history.length || now - history.at(-1).at >= 60_000)) history.push({ at: now, bytes });
  const recent = history.filter(row => row.at >= now - 11 * 60_000);
  const growth = recent.length >= 8 && recent.at(-1).at - recent[0].at >= 9 * 60_000
    ? recent.at(-1).bytes - recent[0].bytes : 0;
  return { bytes, first: old?.first ?? bytes, at: now, history: history.slice(-60),
    warning: bytes !== null && growth >= 256 * 1024 ** 2 ? `近约 10 分钟增长 ${Math.round(growth / 1024 ** 2)} MB，请检查负载。` : null };
}

class MemoryMonitor {
  constructor(read = readWorkingSets) {
    this.read = read;
    this.samples = new Map();
    this.next = 0;
    this.pending = null;
  }

  snapshot(registry) {
    const games = registry.entries.map(({ id, name }) => {
      const game = registry.get(id);
      return { id, name, port: game.config.port, pid: game.child?.pid, started: game.started };
    }).filter(game => game.pid);
    const key = game => [game.id, game.pid, game.started].join('/');
    if (games.length && !this.pending && Date.now() >= this.next) {
      this.pending = this.read().then(rows => processTreeBytes(rows, games.map(game => game.pid)))
        .catch(() => new Map()).then(totals => {
          const samples = new Map();
          for (const game of games) {
            const bytes = totals.get(game.pid) ?? null;
            const old = this.samples.get(key(game));
            samples.set(key(game), trackMemory(old, bytes, Date.now()));
          }
          this.samples = samples;
        }).finally(() => {
          this.next = Date.now() + 60_000;
          this.pending = null;
        });
    }
    const bytes = process.memoryUsage.rss();
    this.panel = trackMemory(this.panel, bytes, Date.now());
    return { panel: this.panel, games: games.map(game => ({
      name: game.name, port: game.port, ...this.samples.get(key(game)),
    })) };
  }
}

class ServerRegistry {
  constructor(dataDir, roots) {
    this.dataDir = dataDir;
    this.roots = roots;
    this.file = path.join(dataDir, 'servers.json');
    this.entries = [{ id: 'main', name: '主服务器' }];
    this.games = new Map();
  }

  async init() {
    try {
      const saved = JSON.parse(await fs.readFile(this.file, 'utf8'));
      if (!Array.isArray(saved.servers) || !saved.servers.length || saved.servers.length > 32 ||
          saved.servers[0]?.id !== 'main' || saved.servers.some(row =>
            !/^(?:main|[a-f0-9]{12})$/.test(row.id) || typeof row.name !== 'string' ||
            !row.name.trim() || row.name.length > 40) ||
          new Set(saved.servers.map(row => row.id)).size !== saved.servers.length) {
        throw new Error('服务器列表格式无效');
      }
      this.entries = saved.servers;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    for (const entry of this.entries) {
      const game = new GameManager(this.folder(entry.id), this.roots);
      game.managedPids = () => new Set([...this.games.values()].map(item => item.child?.pid).filter(Boolean));
      await game.init();
      this.games.set(entry.id, game);
    }
    const ports = this.list().filter(row => row.executable).map(row => row.port);
    if (new Set(ports).size !== ports.length) throw new Error('多个面板服务器配置了同一游戏端口，请检查 data/servers.json');
  }

  folder(id) { return id === 'main' ? this.dataDir : path.join(this.dataDir, 'servers', id); }

  list() {
    return this.entries.map(row => {
      const game = this.games.get(row.id);
      return { ...row, port: game?.config.port || 7777, executable: game?.config.executable || '',
        mode: game?.crashTimer ? 'recovering' : game?.child || game?.starting || game?.finishing ? 'managed' : 'stopped' };
    });
  }

  get(id = 'main') {
    const game = this.games.get(id);
    if (!game) throw new HttpError(404, '找不到所选游戏服务器，请刷新页面');
    return game;
  }

  entry(id) {
    const row = this.entries.find(item => item.id === id);
    if (!row) throw new HttpError(404, '找不到所选游戏服务器，请刷新页面');
    return row;
  }

  validateName(name) {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 40 || /[\x00-\x1f\x7f]/.test(name)) {
      throw new HttpError(400, '服务器名称须为 1 到 40 个可显示字符');
    }
    return name.trim();
  }

  assertPort(id, port) {
    if (this.list().some(row => row.id !== id && row.executable && row.port === port)) {
      throw new HttpError(409, `游戏端口 ${port} 已被另一台面板服务器使用`);
    }
  }

  async save() {
    await fs.mkdir(this.dataDir, { recursive: true });
    const temp = `${this.file}.${process.pid}.tmp`;
    await fs.writeFile(temp, JSON.stringify({ version: 1, servers: this.entries }, null, 2), { mode: 0o600 });
    try { await fs.rename(temp, this.file); }
    catch (error) {
      if (!['EEXIST', 'EPERM'].includes(error.code)) throw error;
      await fs.copyFile(temp, this.file);
      await fs.rm(temp, { force: true });
    }
  }

  async create({ name, executable, port, playersCommand, consoleEncoding }) {
    name = this.validateName(name);
    if (this.entries.length >= 32) throw new HttpError(409, '最多管理 32 台游戏服务器');
    this.assertPort('', port);
    const id = crypto.randomBytes(6).toString('hex');
    const game = new GameManager(this.folder(id), this.roots);
    game.managedPids = () => new Set([...this.games.values()].map(item => item.child?.pid).filter(Boolean));
    await game.init();
    try { await game.configure(executable, port, playersCommand, consoleEncoding); }
    catch (error) { game.playerStore.close(); throw error; }
    this.games.set(id, game);
    this.entries.push({ id, name });
    try { await this.save(); }
    catch (error) { this.entries.pop(); this.games.delete(id); game.playerStore.close(); throw error; }
    return { id, name, ...game.config };
  }

  async configure(id, values) {
    const game = this.get(id);
    this.assertPort(id, values.port);
    return game.configure(values.executable, values.port, values.playersCommand, values.consoleEncoding);
  }

  async rename(id, name) {
    const entry = this.entry(id);
    const previous = entry.name;
    entry.name = this.validateName(name);
    try { await this.save(); }
    catch (error) { entry.name = previous; throw error; }
    return { ...entry };
  }

  async remove(id) {
    if (id === 'main') throw new HttpError(409, '不能删除默认服务器');
    const game = this.get(id);
    if (game.child || game.starting || game.crashTimer || game.finishing) throw new HttpError(409, '请先关闭这台游戏服务器');
    if ((await game.externalProcesses()).length) throw new HttpError(409, '检测到这台游戏服务器仍在原窗口运行');
    if (game.child || game.starting || game.crashTimer || game.finishing) throw new HttpError(409, '服务器状态已改变');
    const entry = this.entry(id);
    this.entries = this.entries.filter(row => row.id !== id);
    this.games.delete(id);
    try { await this.save(); }
    catch (error) { this.entries.push(entry); this.games.set(id, game); throw error; }
    await game.playerStore.writeQueue.catch(() => {});
    game.playerStore.close();
    // Keep files and player history on disk so an accidental removal can be recovered.
    return { ok: true };
  }
}

module.exports = { trackMemory, MemoryMonitor, GameManager, ServerRegistry, ConsoleLineDecoder, encodeQqConsoleCommand };
