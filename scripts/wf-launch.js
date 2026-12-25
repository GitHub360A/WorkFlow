#!/usr/bin/env node
/**
 * WorkFlow 统一启动器（Windows，Node 原生实现）
 *
 * 背景：2026-12-25 机主要求「WorkBuddy 拉起 WorkFlow、WorkFlow 拉起 WorkBuddy 都要靠自身能力，
 * 不要靠 PowerShell / cmd」。所以两个桌面入口（启动WorkFlow.vbs / 启动WorkBuddy.vbs）都只做一件事：
 * 用 WorkFlow 自带的 node 运行时跑这个脚本，真实逻辑全在这里——不再经过 .cmd、也不再调 PowerShell。
 *
 * 铁律（沿用 1.15.x）：
 *  1) 只补缺、不杀进程：WorkBuddy 已在跑但没开调试端口时，保持原样，绝不 taskkill；
 *  2) 单飞锁：同一时刻只允许一条启动链；
 *  3) 全程无窗口：node.exe 由 wscript 隐藏唤起，日志只写文件。
 *
 * 用法：
 *   node wf-launch.js --entry=workbuddy   # 桌面 WorkBuddy 图标走这里（先保证客户端，再保证守护链）
 *   node wf-launch.js --entry=workflow    # 桌面 WorkFlow 图标走这里（同一套逻辑，幂等）
 *   node wf-launch.js --dry-run           # 只判定、不拉起（验证用）
 */
'use strict';

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const APP_DIR = 'D:\\Program Files\\WorkFlow';
const DATA_DIR = 'E:\\workbuddy\\WorkFlow\\reports\\data-1.14.13';
const LOG = 'E:\\workbuddy\\WorkFlow\\reports\\launcher.log';
const NODE = path.join(APP_DIR, 'scripts', 'runtime', 'node', 'node.exe');
const WATCHDOG = path.join(APP_DIR, 'scripts', 'watchdog.js');
const LOCK = path.join(os.tmpdir(), 'wf-launch.lock');
const PROFILE_ID = 'workbuddy-cn';
const PORT = 17900;
const CDP_PORT = 9226;
const WB_ROOT = 'D:\\Program Files\\WorkBuddy';
const WB_USER_DATA = 'C:\\Users\\admin\\.workbuddy\\app';
const SESSION_DIR = path.join(process.env.USERPROFILE || 'C:\\Users\\admin', '.workbuddy', 'app', 'session');

const argv = process.argv.slice(2);
const DRY = argv.includes('--dry-run');
const ENTRY = (argv.find((a) => a.startsWith('--entry=')) || '--entry=workflow').split('=')[1];

function log(msg) {
  const line = `[${new Date().toISOString()}] [${ENTRY}] ${msg}\r\n`;
  try { fs.appendFileSync(LOG, line); } catch (_) {}
  if (DRY) process.stdout.write(line);
}

// ---------- 基础探测（纯 Node，无 PowerShell / cmd） ----------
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

// 只读进程表（tasklist 是系统自带可执行文件，不是 shell），用于判断 WorkBuddy 是否在跑
function workBuddyRunning() {
  try {
    const r = spawnSync('tasklist.exe', ['/FI', 'IMAGENAME eq WorkBuddy-app.exe', '/FO', 'CSV', '/NH'], {
      encoding: 'utf8', windowsHide: true, timeout: 15000,
    });
    const out = String((r && r.stdout) || '');
    return /WorkBuddy-app\.exe/i.test(out) && !/INFO:|No tasks|没有运行/i.test(out);
  } catch (_) { return false; }
}

// 客户端升级会换 versions\<ver> 目录：按版本号取最高的一套，避免硬编码 5.13.2 失效
function resolveWorkBuddyBinary() {
  const envBin = process.env.WFSWITCH_WORKBUDDY_BIN;
  if (envBin && fs.existsSync(envBin)) return envBin;
  try {
    const versionsDir = path.join(WB_ROOT, 'versions');
    const dirs = fs.readdirSync(versionsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort((a, b) => {
        const pa = a.split('.').map((n) => parseInt(n, 10) || 0);
        const pb = b.split('.').map((n) => parseInt(n, 10) || 0);
        for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
          const d = (pa[i] || 0) - (pb[i] || 0);
          if (d) return d;
        }
        return 0;
      });
    for (let i = dirs.length - 1; i >= 0; i--) {
      for (const name of ['WorkBuddy-app.exe', 'WorkBuddyAI-app.exe']) {
        const p = path.join(versionsDir, dirs[i], name);
        if (fs.existsSync(p)) return p;
      }
    }
  } catch (_) {}
  return '';
}

// ---------- 单飞锁 ----------
function acquireLock() {
  try {
    if (fs.existsSync(LOCK)) {
      const st = fs.statSync(LOCK);
      const ageMin = (Date.now() - st.mtimeMs) / 60000;
      const pid = parseInt(String(fs.readFileSync(LOCK, 'utf8') || '').trim(), 10);
      let alive = false;
      if (pid) {
        try { process.kill(pid, 0); alive = true; } catch (_) { alive = false; }
      }
      if (ageMin > 10 || !alive) {
        try { fs.unlinkSync(LOCK); } catch (_) {}
      } else {
        return false;
      }
    }
    fs.writeFileSync(LOCK, String(process.pid), { flag: 'w' });
    return true;
  } catch (_) {
    return true; // 锁本身出问题时宁可继续，也不能让桌面入口点了没反应
  }
}
function releaseLock() { try { fs.unlinkSync(LOCK); } catch (_) {} }

// ---------- 1.15.3 遗留：拉起客户端前清可再生缓存（只改名留档，不删会话/凭据） ----------
function cleanClientCache(minMB = 512, minFiles = 8000) {
  if (!fs.existsSync(SESSION_DIR)) { log('cache: 没有 app\\session 目录，跳过'); return; }
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 13);
  for (const name of ['Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache']) {
    const dir = path.join(SESSION_DIR, name);
    if (!fs.existsSync(dir)) continue;
    let bytes = 0; let files = 0;
    try {
      const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(p);
          else { files++; try { bytes += fs.statSync(p).size; } catch (_) {} }
        }
      };
      walk(dir);
    } catch (_) {}
    const mb = Math.round((bytes / (1024 * 1024)) * 10) / 10;
    if (mb < minMB && files < minFiles) { log(`cache: ${name} ${mb} MB / ${files} 文件，未达阈值，跳过`); continue; }
    const dest = path.join(SESSION_DIR, `${name}.bak-${stamp}`);
    if (DRY) { log(`[dry-run] cache: 会改名 ${name}（${mb} MB / ${files} 文件）-> ${path.basename(dest)}`); continue; }
    try { fs.renameSync(dir, dest); log(`cache: 已改名 ${name}（${mb} MB / ${files} 文件）-> ${path.basename(dest)}`); }
    catch (e) { log(`cache: 改名失败 ${name}: ${e.message}`); }
  }
}

// ---------- 守护链拉起（直接 spawn node watchdog，cwd + env 都在本进程里给足） ----------
function startChain() {
  const env = Object.assign({}, process.env, {
    WFSWITCH_PROFILE: PROFILE_ID,
    WFSWITCH_DATA_DIR: DATA_DIR,
    WFSWITCH_PORT: String(PORT),
    WFSWITCH_CDP_PORT: String(CDP_PORT),
    WFSWITCH_APP_DIR: APP_DIR,
  });
  const wbBin = resolveWorkBuddyBinary();
  if (wbBin) env.WFSWITCH_WORKBUDDY_BIN = wbBin;
  const auth = path.join(process.env.USERPROFILE || 'C:\\Users\\admin', '.workbuddy', 'auth', 'workbuddy-desktop.info');
  env.WFSWITCH_AUTH_FILE = fs.existsSync(auth) ? auth : path.join(DATA_DIR, 'auth-copy', 'workbuddy-desktop.info');
  if (!fs.existsSync(NODE) || !fs.existsSync(WATCHDOG)) {
    log('拉起失败：node.exe 或 watchdog.js 不存在（程序目录被动过？）');
    return false;
  }
  const launchLog = path.join('E:\\workbuddy\\WorkFlow\\reports', 'keepalive-launch.log');
  let out = 'ignore';
  try { out = fs.openSync(launchLog, 'a'); } catch (_) {}
  try {
    const child = spawn(NODE, [WATCHDOG], {
      cwd: APP_DIR,
      env,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', out, out],
    });
    child.unref();
    log(`已拉起 watchdog pid=${child.pid}（cwd=${APP_DIR}，env 由本进程直接注入）`);
    return true;
  } catch (e) {
    log(`拉起 watchdog 失败: ${e.message}`);
    return false;
  } finally {
    if (typeof out === 'number') { try { fs.closeSync(out); } catch (_) {} }
  }
}

async function waitPort(port, seconds) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (await portOpen(port)) return true;
    await new Promise((r) => setTimeout(r, 3000));
  }
  return await portOpen(port);
}

(async () => {
  const t0 = Date.now();
  log(`启动开始（dry-run=${DRY}）`);
  if (!acquireLock()) { log('另一个启动器正在跑，本次跳过'); return; }
  try {
    // ① WorkBuddy：只在没跑时补拉；跑着就不碰（尤其不开调试端口时也保持原样）
    const running = workBuddyRunning();
    if (running) {
      log('WorkBuddy 已在运行，保持原样（不杀、不重启）');
    } else {
      const bin = resolveWorkBuddyBinary();
      if (!bin) {
        log('未找到 WorkBuddy 主程序（versions\\*\\WorkBuddy-app.exe），跳过客户端拉起');
      } else if (DRY) {
        log(`[dry-run] 会以 --remote-debugging-port=${CDP_PORT} 启动 ${bin}`);
      } else {
        cleanClientCache();
        try {
          const child = spawn(bin, [`--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${WB_USER_DATA}`], {
            cwd: path.dirname(bin),
            detached: true,
            windowsHide: false, // GUI 程序必须让窗口自己显示，隐藏会只剩托盘
            stdio: 'ignore',
            env: process.env,
          });
          child.unref();
          log(`已拉起 WorkBuddy pid=${child.pid}: ${bin}`);
        } catch (e) { log(`拉起 WorkBuddy 失败: ${e.message}`); }
      }
    }

    // ② WorkFlow 守护链：17900 + 47932 都在就什么都不做
    const [api, wd] = [await portOpen(PORT), await portOpen(47932)];
    if (api && wd) {
      log('守护链健康（17900/47932 均在监听），无动作');
    } else {
      log(`守护链异常：17900=${api} 47932=${wd}，准备只拉起 WorkFlow 自己的 watchdog`);
      if (api) {
        log('17900 仍在监听，判定为过渡状态，本次不重复拉起');
      } else {
        const lockFile = path.join(DATA_DIR, '.daemon.lock');
        if (fs.existsSync(lockFile)) {
          if (DRY) log('[dry-run] 会清掉陈旧 .daemon.lock');
          else { try { fs.unlinkSync(lockFile); log('已清掉陈旧 .daemon.lock'); } catch (_) {} }
        }
        if (DRY) log('[dry-run] 会拉起 watchdog（不碰 WorkBuddy）');
        else {
          startChain();
          const ok = await waitPort(PORT, 45);
          log(`拉起后复查：17900=${ok}`);
        }
      }
    }
    log(`启动结束，用时 ${Date.now() - t0} ms`);
  } catch (e) {
    log(`异常：${e.message}`);
  } finally {
    releaseLock();
  }
})();
