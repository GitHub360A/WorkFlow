#!/usr/bin/env node
/**
 * WorkBuddy 启动即拉起 WorkFlow（Node 原生常驻监听，1.15.16 新增）
 *
 * 背景：1.15.15 已把「双向互拉」搬到 WorkFlow 自己的 Node 启动器（wf-launch.js），但只有点桌面两个图标
 * （启动WorkBuddy.vbs / 启动WorkFlow.vbs）时才立刻互拉；直接双击 WorkBuddy-app.exe 启动时，只能等
 * WorkFlow-KeepAlive 那个 5 分钟节拍兜底。机主要求「客户端一启动就把 WorkFlow 拉起来」。
 *
 * 本脚本就是一个常驻的轻量进程（wscript 无窗口唤起，随登录启动）：
 *   每 4 秒看一次 WorkBuddy 进程 + 17900 端口；只在「客户端在跑、WorkFlow 没起」时动作，
 *   动作方式是 node 直接跑 wf-launch.js --entry=workflow（同一套自身启动逻辑，不经过 cmd / PowerShell）。
 * 铁律：
 *   1) 绝不杀、不重启 WorkBuddy（只 tasklist 只读判断）；
 *   2) 不新增任何窗口（wscript Run 的窗口样式传 0，node 自身 windowsHide）；
 *   3) 可暂停：存在 %TEMP%\wf-watch.pause 就只记日志不动手（测试停链时用）；
 *   4) 动作带防抖（20 秒内不重复触发同一次启动），避免链在起的过程中被连环拉。
 *
 * 用法：node wf-watch-client.js [--once] [--dry-run] [--interval=4000]
 */
'use strict';

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const APP_DIR = 'D:\\Program Files\\WorkFlow';
const DATA_DIR = 'E:\\workbuddy\\WorkFlow\\reports\\data-1.14.13';
const LOG = 'E:\\workbuddy\\WorkFlow\\reports\\client-watch.log';
const STATE = path.join(DATA_DIR, 'client-watch.json');
const NODE = path.join(APP_DIR, 'scripts', 'runtime', 'node', 'node.exe');
const LAUNCHER = path.join(APP_DIR, 'scripts', 'wf-launch.js');
const LOCK = path.join(os.tmpdir(), 'wf-watch-client.lock');
const PAUSE = path.join(os.tmpdir(), 'wf-watch.pause');
const PORT = 17900;

const argv = process.argv.slice(2);
const ONCE = argv.includes('--once');
const DRY = argv.includes('--dry-run');
const INTERVAL = Math.max(2000, Number((argv.find((a) => a.startsWith('--interval=')) || '--interval=4000').split('=')[1]) || 4000);

function log(msg) {
  const line = `[${new Date().toISOString().slice(0, 19)}] ${msg}\r\n`;
  try { fs.appendFileSync(LOG, line); } catch (_) {}
  if (DRY || ONCE) process.stdout.write(line);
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

// 只读进程表（tasklist 是系统自带可执行文件，不是 shell）
function workBuddyRunning() {
  try {
    const r = spawnSync('tasklist.exe', ['/FI', 'IMAGENAME eq WorkBuddy-app.exe', '/FO', 'CSV', '/NH'], {
      encoding: 'utf8', windowsHide: true, timeout: 15000,
    });
    const out = String((r && r.stdout) || '');
    return /WorkBuddy-app\.exe/i.test(out) && !/INFO:|No tasks|没有运行/i.test(out);
  } catch (_) { return false; }
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (_) { return false; }
}

// 单实例：本脚本是常驻的，绝不能被第二份叠加（计划任务补起时会重复触发）
function takeLock() {
  try {
    if (fs.existsSync(LOCK)) {
      const pid = parseInt(String(fs.readFileSync(LOCK, 'utf8') || '').trim(), 10);
      if (pid && pid !== process.pid && pidAlive(pid)) return false;
      try { fs.unlinkSync(LOCK); } catch (_) {}
    }
    fs.writeFileSync(LOCK, String(process.pid));
    return true;
  } catch (_) { return true; }
}

function triggerLaunch(reason) {
  if (!fs.existsSync(NODE) || !fs.existsSync(LAUNCHER)) {
    log(`触发失败：node.exe 或 wf-launch.js 不存在（程序目录被动过？）`);
    return false;
  }
  if (DRY) { log(`[dry-run] 会触发 wf-launch.js --entry=workflow（${reason}）`); return true; }
  let out = 'ignore';
  try { out = fs.openSync('E:\\workbuddy\\WorkFlow\\reports\\client-watch-launch.log', 'a'); } catch (_) {}
  try {
    const child = spawn(NODE, [LAUNCHER, '--entry=workflow'], {
      cwd: APP_DIR, detached: true, windowsHide: true, stdio: ['ignore', out, out],
    });
    child.unref();
    log(`已触发 wf-launch（${reason}）pid=${child.pid}`);
    return true;
  } catch (e) {
    log(`触发 wf-launch 失败：${e.message}`);
    return false;
  } finally { if (typeof out === 'number') { try { fs.closeSync(out); } catch (_) {} } }
}

function writeState(patch) {
  let cur = {};
  try { cur = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch (_) {}
  const next = Object.assign(cur, { at: new Date().toISOString(), pid: process.pid }, patch || {});
  try { fs.writeFileSync(STATE, JSON.stringify(next), 'utf8'); } catch (_) {}
}

async function cycle(prev) {
  const paused = fs.existsSync(PAUSE);
  const wb = workBuddyRunning();
  const api = await portOpen(PORT);
  const now = Date.now();
  let action = 'none';

  if (paused) {
    action = 'paused';
    if (prev.paused !== true) log('检测到暂停开关（%TEMP%\\wf-watch.pause），本次只记状态不动手');
  } else if (wb && !api) {
    const lastAt = Number(prev.lastTriggerAt || 0);
    if (now - lastAt < 20000) {
      action = 'debounced';
      log(`客户端在跑、WorkFlow 未就绪，但 ${Math.round((now - lastAt) / 1000)} 秒前刚触发过，本次跳过（防抖）`);
    } else if (triggerLaunch('客户端已启动 + 17900 未监听')) {
      action = 'triggered';
      prev.lastTriggerAt = now;
    } else {
      action = 'trigger-failed';
    }
  } else if (wb && api && prev.api17900 !== true) {
    log('客户端在跑且 WorkFlow 已就绪，进入静默监听');
  } else if (!wb && api && prev.wbRunning !== false) {
    log('客户端未在运行（WorkFlow 继续值守），保持监听');
  }

  // 心跳日志每 30 分钟一条，避免日志膨胀；状态文件每次都写（很小）
  if (now - Number(prev.lastBeatAt || 0) > 30 * 60 * 1000) {
    log(`心跳：客户端=${wb ? '在跑' : '未运行'} 17900=${api ? '在' : '不在'} 间隔=${INTERVAL}ms`);
    prev.lastBeatAt = now;
  }
  if (prev.wbRunning !== wb || prev.api17900 !== api || prev.action !== action) {
    writeState({ wbRunning: wb, api17900: api, action });
  }
  prev.wbRunning = wb;
  prev.api17900 = api;
  prev.paused = paused;
  prev.action = action;
  return prev;
}

(async () => {
  if (!takeLock()) { log('已有监听进程在跑，本份直接退出'); return; }
  log(`启动监听（pid=${process.pid} 间隔=${INTERVAL}ms dry-run=${DRY} once=${ONCE}）`);
  const prev = { lastTriggerAt: 0, lastBeatAt: 0 };
  const cleanup = () => { try { if (parseInt(String(fs.readFileSync(LOCK, 'utf8') || '').trim(), 10) === process.pid) fs.unlinkSync(LOCK); } catch (_) {} };
  process.on('exit', cleanup);
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { log(`收到 ${sig}，退出监听`); cleanup(); process.exit(0); });
  if (ONCE) {
    await cycle(prev);
    cleanup();
    return;
  }
  // 常驻：单次异常只记日志，绝不退出（退出就意味着客户端直启时没人拉 WorkFlow 了）
  for (;;) {
    try { await cycle(prev); } catch (e) { log(`本轮异常：${e.message}`); }
    await new Promise((r) => setTimeout(r, INTERVAL));
  }
})();
