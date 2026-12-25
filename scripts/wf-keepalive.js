#!/usr/bin/env node
/**
 * WorkFlow 守护链看门（Node 原生实现，替代 wf-keepalive.ps1）
 *
 * 由计划任务每 5 分钟触发一次，入口是 WorkFlow 自带的 wf-keepalive.vbs（wscript 唤起，无窗口）：
 *   wscript.exe //nologo "D:\Program Files\WorkFlow\wf-keepalive.vbs"
 * 铁律：只检查/只拉起 WorkFlow 自己的 watchdog+daemon，绝不碰 WorkBuddy / DBFlow / 豆包。
 *
 * 用法：node wf-keepalive.js [--dry-run] [--snapshot-only]
 */
'use strict';

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const APP_DIR = 'D:\\Program Files\\WorkFlow';
const DATA_DIR = 'E:\\workbuddy\\WorkFlow\\reports\\data-1.14.13';
const LOG = 'E:\\workbuddy\\WorkFlow\\reports\\keepalive.log';
const STATE = path.join(DATA_DIR, 'keepalive-state.json');
const LOCK = path.join(os.tmpdir(), 'wf-keepalive.lock');
const NODE = path.join(APP_DIR, 'scripts', 'runtime', 'node', 'node.exe');
const WATCHDOG = path.join(APP_DIR, 'scripts', 'watchdog.js');
const PORT = 17900;
const WD_PORT = 47932;
const PROFILE_ID = 'workbuddy-cn';
// 1.15.16：随登录常驻的「客户端启动监听」也要看住（它挂了就没人把「直启客户端」接上 WorkFlow）
const WATCH_LOCK = path.join(os.tmpdir(), 'wf-watch-client.lock');
const WATCH_VBS = path.join(APP_DIR, 'wf-watch-client.vbs');

const argv = process.argv.slice(2);
const DRY = argv.includes('--dry-run');
const SNAP_ONLY = argv.includes('--snapshot-only');

function log(msg) {
  const line = `[${new Date().toISOString().slice(0, 19)}] ${msg}\r\n`;
  try { fs.appendFileSync(LOG, line); } catch (_) {}
  if (DRY || SNAP_ONLY) process.stdout.write(line);
}

function portOpen(port, timeout = 700) {
  return new Promise((resolve) => {
    const s = new net.Socket();
    let done = false;
    const finish = (ok) => { if (done) return; done = true; try { s.destroy(); } catch (_) {} resolve(ok); };
    s.setTimeout(timeout);
    s.once('connect', () => finish(true));
    s.once('timeout', () => finish(false));
    s.once('error', () => finish(false));
    s.connect(port, '127.0.0.1');
  });
}

function tail(file, bytes) {
  try {
    const fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    return buf.toString('utf8');
  } catch (_) { return ''; }
}

// 现场存证：心跳停摆时刻 + 看门日志尾 + 关键进程 + 系统事件 + 机器已运行时长
function snapshot() {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '').replace(/(\d{8})(\d{6})/, '$1-$2');
  const out = path.join(DATA_DIR, `keepalive-incident-${stamp}.json`);
  const snap = { at: new Date().toISOString() };
  const hbFile = path.join(DATA_DIR, 'watchdog.heartbeat');
  try {
    snap.heartbeat = JSON.parse(fs.readFileSync(hbFile, 'utf8'));
    if (snap.heartbeat && snap.heartbeat.at) {
      snap.heartbeatAgeS = Math.round((Date.now() - new Date(snap.heartbeat.at).getTime()) / 1000);
    }
  } catch (_) { snap.heartbeat = null; }
  snap.watchdogLogTail = tail(path.join(DATA_DIR, 'watchdog.log'), 4096).split(/\r?\n/).filter(Boolean).slice(-3);
  try {
    const r = spawnSync('tasklist.exe', ['/FI', 'IMAGENAME eq node.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    snap.nodeProcesses = String((r && r.stdout) || '').split(/\r?\n/).filter((l) => l.trim()).slice(0, 40);
  } catch (_) { snap.nodeProcesses = []; }
  try {
    const r = spawnSync('wevtutil.exe', ['qe', 'System', '/c:20', '/rd:true', '/f:text'], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
    snap.systemEvents = String((r && r.stdout) || '').split(/\r?\n\r?\n/).filter(Boolean).slice(0, 10).map((b) => b.replace(/\r?\n/g, ' ').slice(0, 200));
  } catch (_) { snap.systemEvents = []; }
  snap.osUptimeS = Math.round(os.uptime());
  try {
    fs.writeFileSync(out, JSON.stringify(snap, null, 2), 'utf8');
    log(`现场已存证：${out}`);
  } catch (e) { log(`存证失败：${e.message}`); }
  return out;
}

function relaunch() {
  const env = Object.assign({}, process.env, {
    WFSWITCH_PROFILE: PROFILE_ID,
    WFSWITCH_DATA_DIR: DATA_DIR,
    WFSWITCH_PORT: String(PORT),
    WFSWITCH_CDP_PORT: '9226',
    WFSWITCH_APP_DIR: APP_DIR,
  });
  try {
    const vdir = 'D:\\Program Files\\WorkBuddy\\versions';
    const dirs = fs.readdirSync(vdir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    for (let i = dirs.length - 1; i >= 0; i--) {
      for (const n of ['WorkBuddy-app.exe', 'WorkBuddyAI-app.exe']) {
        const p = path.join(vdir, dirs[i], n);
        if (fs.existsSync(p)) { env.WFSWITCH_WORKBUDDY_BIN = p; i = -1; break; }
      }
    }
  } catch (_) {}
  const auth = path.join(process.env.USERPROFILE || 'C:\\Users\\admin', '.workbuddy', 'auth', 'workbuddy-desktop.info');
  env.WFSWITCH_AUTH_FILE = fs.existsSync(auth) ? auth : path.join(DATA_DIR, 'auth-copy', 'workbuddy-desktop.info');
  if (!fs.existsSync(NODE) || !fs.existsSync(WATCHDOG)) { log('拉起失败：node.exe 或 watchdog.js 不存在（程序目录被动过？）'); return false; }
  let out = 'ignore';
  try { out = fs.openSync('E:\\workbuddy\\WorkFlow\\reports\\keepalive-launch.log', 'a'); } catch (_) {}
  try {
    const child = spawn(NODE, [WATCHDOG], { cwd: APP_DIR, env, detached: true, windowsHide: true, stdio: ['ignore', out, out] });
    child.unref();
    log(`已拉起 watchdog pid=${child.pid}（node 直接 spawn，无 cmd/无 PowerShell）`);
    return true;
  } catch (e) { log(`拉起失败：${e.message}`); return false; }
  finally { if (typeof out === 'number') { try { fs.closeSync(out); } catch (_) {} } }
}

// 客户端启动监听（wf-watch-client.js）保活：锁文件里的 pid 活着就不动，否则用同一个 VBS 入口补起
function ensureClientWatch() {
  try {
    if (fs.existsSync(WATCH_LOCK)) {
      const pid = parseInt(String(fs.readFileSync(WATCH_LOCK, 'utf8') || '').trim(), 10);
      if (pid) {
        try { process.kill(pid, 0); return 'alive'; } catch (_) {}
      }
    }
    if (!fs.existsSync(WATCH_VBS)) return 'missing-vbs';
    if (DRY) { log('[dry-run] 会补起客户端启动监听（wf-watch-client.vbs）'); return 'dry-run'; }
    const child = spawn('wscript.exe', ['//nologo', WATCH_VBS], { detached: true, windowsHide: true, stdio: 'ignore' });
    child.unref();
    log(`客户端启动监听不在，已补起 pid=${child.pid}（wscript 无窗口 → node 常驻）`);
    return 'relaunched';
  } catch (e) { log(`补起客户端启动监听失败：${e.message}`); return 'failed'; }
}

async function waitPort(port, seconds) {  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (await portOpen(port)) return true;
    await new Promise((r) => setTimeout(r, 3000));
  }
  return await portOpen(port);
}

(async () => {
  // 单飞锁（本实现只在存在期间占锁文件；异常退出残留按 10 分钟判陈旧）
  try {
    if (fs.existsSync(LOCK)) {
      const ageMin = (Date.now() - fs.statSync(LOCK).mtimeMs) / 60000;
      if (ageMin <= 10) { log('另一个 keepalive 正在跑，跳过'); return; }
      try { fs.unlinkSync(LOCK); } catch (_) {}
    }
    fs.writeFileSync(LOCK, String(process.pid));
  } catch (_) {}
  try {
    if (SNAP_ONLY) { const out = snapshot(); process.stdout.write(`快照: ${out}\n`); return; }
    const api = await portOpen(PORT);
    const wd = await portOpen(WD_PORT);
    let action = 'none';
    if (api && wd) {
      log('健康：17900/47932 均在监听，无动作');
    } else {
      log(`异常：17900=${api} 47932=${wd} → 只拉起 WorkFlow 守护链（不碰 WorkBuddy）`);
      if (DRY) {
        action = 'dry-run';
      } else {
        try { snapshot(); } catch (e) { log(`存证异常：${e.message}`); }
        if (!api) {
          const lockFile = path.join(DATA_DIR, '.daemon.lock');
          if (fs.existsSync(lockFile)) { try { fs.unlinkSync(lockFile); log('已清掉陈旧的 .daemon.lock'); } catch (_) {} }
        }
        action = relaunch() ? 'relaunch' : 'relaunch-failed';
        if (action === 'relaunch') {
          const ok = await waitPort(PORT, 45);
          log(`拉起后复查：17900=${ok}`);
          action = ok ? 'relaunch-ok' : 'relaunch-slow';
        }
      }
    }
    const watch = ensureClientWatch();
    try {
      fs.writeFileSync(STATE, JSON.stringify({ at: new Date().toISOString(), api17900: api, watchdog47932: wd, action, clientWatch: watch }), 'utf8');
    } catch (_) {}
  } finally {
    try { fs.unlinkSync(LOCK); } catch (_) {}
  }
})();
