#!/usr/bin/env node
/**
 * WorkBuddy 启动即拉起 WorkFlow（Node 原生常驻监听，1.15.16 新增；1.15.17 改判据；1.15.18 加运行监控）
 *
 * 背景：1.15.15 已把「双向互拉」搬到 WorkFlow 自己的 Node 启动器（wf-launch.js），但只有点桌面两个图标
 * （启动WorkBuddy.vbs / 启动WorkFlow.vbs）时才立刻互拉；直接双击 WorkBuddy-app.exe 启动时，只能等
 * WorkFlow-KeepAlive 那个 5 分钟节拍兜底。机主要求「客户端一启动就把 WorkFlow 拉起来」。
 *
 * 本脚本就是一个常驻的轻量进程（wscript 无窗口唤起，随登录启动）：
 *   每 3 秒看一次客户端活动证据（9226 调试端口 / 客户端 main.log 新鲜度）+ 17900 端口；只在「客户端在跑、WorkFlow 没起」时动作，
 *   动作方式是 node 直接跑 wf-launch.js --entry=workflow（同一套自身启动逻辑，不经过 cmd / PowerShell）。
 * 铁律：
 *   1) 绝不杀、不重启 WorkBuddy（只做端口与日志文件 mtime 的只读判断）；
 *   2) 不新增任何窗口（wscript Run 的窗口样式传 0，node 自身 windowsHide）；
 *   3) 可暂停：存在 %TEMP%\wf-watch.pause 就只记日志不动手（测试停链时用）；
 *   4) 动作带防抖（20 秒内不重复触发同一次启动），避免链在起的过程中被连环拉。
 *
 * 用法：node wf-watch-client.js [--once] [--dry-run] [--interval=4000]
 */
'use strict';

const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const APP_DIR = 'D:\\Program Files\\WorkFlow';
const DATA_DIR = 'E:\\workbuddy\\WorkFlow\\reports\\data-1.14.13';
const LOG = 'E:\\workbuddy\\WorkFlow\\reports\\client-watch.log';
const STATE = path.join(DATA_DIR, 'client-watch.json');
const NODE = path.join(APP_DIR, 'scripts', 'runtime', 'node', 'node.exe');
const LAUNCHER = path.join(APP_DIR, 'scripts', 'wf-launch.js');
const LOCK = path.join(os.tmpdir(), 'wf-watch-client.lock');
const PAUSE = path.join(os.tmpdir(), 'wf-watch.pause');
const PORT = 17900;
const CDP_PORT = 9226;
// 客户端活动判据（1.15.17 改法）：本机 tasklist 单次实测 11–30 秒（性能计数器异常），
// 4 秒轮询里用它既拖住监听又会 timeout 误判「客户端未在运行」。改成两路廉价证据：
//  ① 9226 调试端口在监听（我方入口拉起的客户端一定带 --remote-debugging-port）；
//  ② 客户端自己的 main.log 最近 300 秒内写过（直启也一样在写，关了就会停）。
const CLIENT_LOGS = [
  'E:\\workbuddy\\data\\.workbuddy\\logs\\main.log',
  'C:\\Users\\admin\\.workbuddy\\logs\\main.log',
];

const argv = process.argv.slice(2);
const ONCE = argv.includes('--once');
const DRY = argv.includes('--dry-run');
const INTERVAL = Math.max(2000, Number((argv.find((a) => a.startsWith('--interval=')) || '--interval=3000').split('=')[1]) || 3000);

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

// 客户端是否在跑：只看两路廉价证据，绝不 4 秒跑一次 tasklist（本机实测单次 11–30 秒）
// 返回 { running, via }，via 写进状态文件，便于事后取证是谁判的
async function workBuddyRunning() {
  if (await portOpen(CDP_PORT)) return { running: true, via: 'cdp-9226' };
  const now = Date.now();
  for (const f of CLIENT_LOGS) {
    try {
      const st = fs.statSync(f);
      if (now - st.mtimeMs <= 300 * 1000) return { running: true, via: 'main.log' };
    } catch (_) {}
  }
  return { running: false, via: 'none' };
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (_) { return false; }
}

// 单实例：本脚本是常驻的，绝不能被第二份叠加（看门补起时会重复触发）
// 坑（1.15.17 实测踩到）：只凭 pid 判活不够 —— Windows 会复用 pid，旧监听被杀后锁里的 9016
// 被 msedge 复用，pidAlive 返回 true，新监听永远不敢起。所以再加一道「锁文件 mtime」：
// 活着的监听每轮都会 touch 锁，超过 120 秒没动就当陈旧锁直接接管。
const LOCK_STALE_MS = 120 * 1000;
function takeLock() {
  try {
    if (fs.existsSync(LOCK)) {
      const pid = parseInt(String(fs.readFileSync(LOCK, 'utf8') || '').trim(), 10);
      const ageMs = Date.now() - fs.statSync(LOCK).mtimeMs;
      if (pid && pid !== process.pid && pidAlive(pid) && ageMs <= LOCK_STALE_MS) return false;
      if (ageMs > LOCK_STALE_MS) log(`陈旧锁（pid=${pid}，${Math.round(ageMs / 1000)} 秒未 touch），直接接管`);
      try { fs.unlinkSync(LOCK); } catch (_) {}
    }
    fs.writeFileSync(LOCK, String(process.pid));
    return true;
  } catch (_) { return true; }
}
function touchLock() {
  try { const now = new Date(); fs.utimesSync(LOCK, now, now); } catch (_) {}
}

// ---- 运行监控（1.15.18 新增）----
// 机主要求「随时能看 WorkFlow 实时运行状态，出问题及时调整修复」。监听本来就 3 秒一拍，顺手每 60 秒
// 采一条快照落盘（不新增进程、不新增窗口、不杀任何东西），并对四类异常当场记告警：
//   ① 17900 连续 3 次采样不在（链真掉了）；② 17900 在监听但 /api/status 3 秒不回（daemon 卡死）；
//   ③ daemon pid 变了（链被重建，即抖动/闪断）；④ watchdog 心跳 ageS > 150（看门自己停了）。
// 采样落 reports\runtime-monitor.jsonl（滚动保留 2 万行，约 8 天），摘要落 data\runtime-monitor-summary.json，
// 告警落 reports\monitor-alerts.log（同类 6 小时去重，避免刷屏淹没真事件）。
const MONITOR = 'E:\\workbuddy\\WorkFlow\\reports\\runtime-monitor.jsonl';
const ALERTS = 'E:\\workbuddy\\WorkFlow\\reports\\monitor-alerts.log';
const SUMMARY = path.join(DATA_DIR, 'runtime-monitor-summary.json');
const TOKEN_FILE = path.join(DATA_DIR, '.api-token');
const SAMPLE_MS = 60 * 1000;
const ALERT_DEDUPE_MS = 6 * 3600 * 1000;
const MONITOR_KEEP_LINES = 20000;
const WD_STALL_AGE_S = 150;

const mon = { lastSampleAt: 0, lastDaemonPid: null, flaps: 0, apiMiss: 0, dedupe: Object.create(null), wb: false, via: 'none' };

function apiGet(p, timeout = 3000) {
  return new Promise((resolve) => {
    let token = '';
    try { token = String(fs.readFileSync(TOKEN_FILE, 'utf8')).trim(); } catch (_) {}
    let done = false;
    const finish = (r) => { if (!done) { done = true; resolve(r); } };
    let req;
    try {
      req = http.request({ host: '127.0.0.1', port: PORT, path: p, method: 'GET', headers: { 'X-WorkFlow-Token': token }, timeout }, (res) => {
        let body = '';
        res.on('data', (d) => { body += d; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(body); } catch (_) {}
          finish({ ok: res.statusCode === 200 && json !== null, status: res.statusCode, body: json });
        });
      });
    } catch (_) { return finish({ ok: false, status: 0, body: null }); }
    req.on('timeout', () => { try { req.destroy(); } catch (_) {} finish({ ok: false, status: 0, body: null }); });
    req.on('error', () => finish({ ok: false, status: 0, body: null }));
    req.end();
  });
}

function alertOnce(kind, msg) {
  const now = Date.now();
  if (mon.dedupe[kind] && now - mon.dedupe[kind] < ALERT_DEDUPE_MS) return;
  mon.dedupe[kind] = now;
  try { fs.appendFileSync(ALERTS, `[${new Date().toISOString().slice(0, 19)}] ${kind} ${msg}\r\n`); } catch (_) {}
  log(`监控告警 [${kind}] ${msg}`);
}

function monitorLines() {
  try { return fs.readFileSync(MONITOR, 'utf8').split(/\r?\n/).filter(Boolean); } catch (_) { return []; }
}

function writeSummary(last) {
  const lines = monitorLines();
  const since = Date.now() - 24 * 3600 * 1000;
  const win = [];
  for (const l of lines) {
    try { const o = JSON.parse(l); if (Date.parse(o.at) >= since) win.push(o); } catch (_) {}
  }
  const total = win.length;
  const down = win.filter((o) => !o.api).length;
  const flaps = total > 1 ? Math.max(0, (win[total - 1].flaps || 0) - (win[0].flaps || 0)) : 0;
  const s = {
    at: last.at, windowHours: 24, samples: total,
    apiUpPct: total ? Number(((1 - down / total) * 100).toFixed(1)) : null,
    apiDownSamples: down, flaps24h: flaps, flapsTotal: mon.flaps, wdStallAgeS: WD_STALL_AGE_S, last,
  };
  try { fs.writeFileSync(SUMMARY, JSON.stringify(s), 'utf8'); } catch (_) {}
  if (lines.length > MONITOR_KEEP_LINES) {
    try { fs.writeFileSync(MONITOR, lines.slice(-MONITOR_KEEP_LINES).join('\n') + '\n', 'utf8'); } catch (_) {}
  }
}

async function sampleRuntime(wb, api, via, now) {
  if (now - mon.lastSampleAt < SAMPLE_MS) return;
  mon.lastSampleAt = now;
  const st = api ? await apiGet('/api/status') : { ok: false, status: 0, body: null };
  const hc = api && st.ok ? await apiGet('/api/health-chain') : { ok: false, status: 0, body: null };
  const daemonPid = (st.ok && st.body && st.body.pid) ? Number(st.body.pid) : null;
  const version = (st.ok && st.body) ? (st.body.version || null) : null;
  const cdp = !!(st.ok && st.body && st.body.cdp && st.body.cdp.connected === true);
  const wd = (hc.ok && hc.body && hc.body.watchdog) ? hc.body.watchdog : {};
  const rec = {
    at: new Date().toISOString(), wb, via, api, daemonPid, version, cdp,
    wdPid: wd.pid === undefined ? null : wd.pid, wdAgeS: wd.ageS === undefined ? null : wd.ageS, flaps: mon.flaps,
  };
  try { fs.appendFileSync(MONITOR, JSON.stringify(rec) + '\n'); } catch (_) {}
  if (!api) {
    mon.apiMiss += 1;
    if (mon.apiMiss >= 3) alertOnce('api-down', `17900 连续 ${mon.apiMiss} 次采样不在（60 秒一次）`);
  } else {
    mon.apiMiss = 0;
    if (!st.ok) {
      // 1.15.21：单发超时不告警（09:27 出过一次 3 秒超时，事后复测 19–44ms 正常，属于偶发）。
      // 连续两拍（≥2 分钟）都不回才算真卡住，避免假告警淹掉真事件。
      mon.slowStreak = (mon.slowStreak || 0) + 1;
      if (mon.slowStreak >= 2) alertOnce('api-unresponsive', `17900 在监听但 /api/status 连续 ${mon.slowStreak} 拍（${mon.slowStreak} 分钟）不回（daemon 可能卡住）`);
    } else {
      mon.slowStreak = 0;
    }
  }
  if (daemonPid && mon.lastDaemonPid && daemonPid !== mon.lastDaemonPid) {
    mon.flaps += 1;
    alertOnce('chain-flap', `守护链重建：daemon pid ${mon.lastDaemonPid} → ${daemonPid}（版本 ${version}）`);
  }
  if (daemonPid) mon.lastDaemonPid = daemonPid;
  if (wd.ageS !== undefined && wd.ageS !== null && Number(wd.ageS) > WD_STALL_AGE_S) {
    alertOnce('wd-stall', `watchdog 心跳停滞 ageS=${wd.ageS}（pid ${wd.pid}）`);
  }
  writeSummary(rec);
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
  const det = await workBuddyRunning();
  const wb = det.running;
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
      log(`客户端在跑（判据 ${det.via}）、WorkFlow 未就绪，但 ${Math.round((now - lastAt) / 1000)} 秒前刚触发过，本次跳过（防抖）`);
    } else if (triggerLaunch(`客户端已启动（判据 ${det.via}）+ 17900 未监听`)) {
      action = 'triggered';
      prev.lastTriggerAt = now;
    } else {
      action = 'trigger-failed';
    }
  } else if (wb && api && prev.api17900 !== true) {
    log(`客户端在跑（判据 ${det.via}）且 WorkFlow 已就绪，进入静默监听`);
  } else if (!wb && api && prev.wbRunning !== false) {
    log('客户端未在运行（9226 未监听、main.log 也超过 5 分钟没写），WorkFlow 继续值守');
  }

  // 心跳日志每 30 分钟一条，避免日志膨胀；状态文件每次都写（很小）
  if (now - Number(prev.lastBeatAt || 0) > 30 * 60 * 1000) {
    log(`心跳：客户端=${wb ? '在跑' : '未运行'} 判据=${det.via} 17900=${api ? '在' : '不在'} 间隔=${INTERVAL}ms`);
    prev.lastBeatAt = now;
  }
  if (prev.wbRunning !== wb || prev.api17900 !== api || prev.action !== action) {
    writeState({ wbRunning: wb, detectVia: det.via, api17900: api, action });
  }
  prev.wbRunning = wb;
  prev.api17900 = api;
  prev.paused = paused;
  prev.action = action;
  mon.wb = wb;
  mon.via = det.via;
  await sampleRuntime(wb, api, det.via, now);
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
    try { touchLock(); await cycle(prev); } catch (e) { log(`本轮异常：${e.message}`); }
    await new Promise((r) => setTimeout(r, INTERVAL));
  }
})();
