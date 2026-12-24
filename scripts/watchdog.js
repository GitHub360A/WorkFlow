#!/usr/bin/env node
/**
 * WorkFlow Windows watchdog.
 *
 * The loopback lock belongs to the OS and disappears automatically when this
 * process exits. watchdog.pid is only a hint for the native install helper;
 * it is never trusted on its own for process termination.
 */
'use strict';
// [WorkFlow 1.14.0 兼容垫片] 旧版 WBSWITCH_* 环境变量名 -> WFSWITCH_*
// 目的：老快捷方式/老脚本仍带旧前缀时不至于静默失效；新代码只认 WFSWITCH_*。
(() => {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('WBSWITCH_')) {
      const renamed = 'WF' + key.slice(2);
      if (process.env[renamed] === undefined) process.env[renamed] = process.env[key];
    }
  }
})();

const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { getProfile, profileDataDir } = require('./profiles.js');

const PROFILE_ID = process.env.WFSWITCH_PROFILE || 'workbuddy-cn';
const PROFILE = getProfile(PROFILE_ID);
const DATA_DIR = process.env.WFSWITCH_DATA_DIR || profileDataDir(PROFILE);
const PID_FILE = path.join(DATA_DIR, 'watchdog.pid');
const LOG_FILE = path.join(DATA_DIR, 'watchdog.log');
// 心跳文件：每 30 秒改写一次。外部看门（wf-keepalive.ps1）与排障都以它为准——
// 进程被强杀时不会留下任何日志，但心跳会“停”在某个时刻，这就是死亡时间。
const HEARTBEAT_FILE = path.join(DATA_DIR, 'watchdog.heartbeat');
const HEARTBEAT_INTERVAL_MS = 30 * 1000;
const DAEMON_FILE = path.join(__dirname, 'daemon.js');
const LOCK_PORT = ({'workbuddy-cn':47932,'workbuddy-ai':47933,'codebuddy-cn':47934,'codebuddy-intl':47935})[PROFILE.id];

let child = null;
let stopping = false;
let restartDelay = 3000;

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(' ')}\n`;
  try { fs.appendFileSync(LOG_FILE, line); } catch (_) {}
  try { process.stdout.write(line); } catch (_) {}
}

function writePidFile() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const temporary = PID_FILE + '.tmp.' + process.pid;
  fs.writeFileSync(temporary, String(process.pid), 'utf8');
  try {
    fs.renameSync(temporary, PID_FILE);
  } catch (_) {
    try { fs.unlinkSync(PID_FILE); } catch (_) {}
    fs.renameSync(temporary, PID_FILE);
  }
}

function removePidFile() {
  try {
    if (Number(fs.readFileSync(PID_FILE, 'utf8').trim()) === process.pid) fs.unlinkSync(PID_FILE);
  } catch (_) {}
}

function writeHeartbeat() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(HEARTBEAT_FILE, JSON.stringify({
      pid: process.pid,
      at: new Date().toISOString(),
      uptimeS: Math.round(process.uptime()),
      daemonPid: child ? child.pid : null,
      stopping,
    }), 'utf8');
  } catch (_) {}
}

function describeDeath(event) {
  // 能走进这里说明是「正常退出 / 未捕获异常」，被外部强杀（taskkill /F）不会留痕，
  // 那种情况只能靠 watchdog.heartbeat 的停摆时刻反推。
  let reason = event;
  if (process.exitCode !== undefined && process.exitCode !== null) reason += ' exitCode=' + process.exitCode;
  log('watchdog 退出：' + reason + ' uptime=' + Math.round(process.uptime()) + 's');
  writeHeartbeat();
}

function startDaemon() {
  if (stopping) return;
  const args = ['--experimental-sqlite', DAEMON_FILE];
  log('启动 daemon: ' + process.execPath + ' ' + args.join(' '));
  child = spawn(process.execPath, args, { stdio: 'ignore', windowsHide: true, env: process.env });
  child.on('error', (error) => log('daemon 启动错误: ' + error.message));
  child.on('exit', (code, signal) => {
    child = null;
    if (stopping) {
      log('daemon 已退出（watchdog 停止中）');
      return;
    }
    const delay = restartDelay;
    log('daemon 退出 code=' + code + ' signal=' + signal + '，' + delay + 'ms 后重启');
    setTimeout(startDaemon, delay);
    restartDelay = Math.min(restartDelay * 2, 60000);
  });
  setTimeout(() => { restartDelay = 3000; }, 60000);
}

function shutdown() {
  if (stopping) return;
  stopping = true;
  log('watchdog 收到停止信号，结束 daemon');
  if (child) {
    try { child.kill(); } catch (_) {}
  }
  setTimeout(() => {
    removePidFile();
    try { lockServer.close(); } catch (_) {}
    process.exit(0);
  }, 800);
}

const lockServer = net.createServer();
lockServer.unref();
lockServer.once('error', (error) => {
  if (error && error.code === 'EADDRINUSE') {
    log('当前 profile 的 watchdog 已在运行，本实例退出');
    process.exit(0);
  }
  throw error;
});
lockServer.listen({ host: '127.0.0.1', port: LOCK_PORT, exclusive: true }, () => {
  writePidFile();
  writeHeartbeat();
  log('watchdog 已获取回环单实例锁 port=' + LOCK_PORT + ' pid=' + process.pid);
  startDaemon();
});

process.on('SIGTERM', () => { describeDeath('SIGTERM'); shutdown(); });
process.on('SIGINT', () => { describeDeath('SIGINT'); shutdown(); });
process.on('SIGHUP', () => { describeDeath('SIGHUP'); shutdown(); });
process.on('uncaughtException', (error) => {
  log('watchdog 未捕获异常: ' + (error && error.stack ? error.stack : error));
  describeDeath('uncaughtException');
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  log('watchdog 未处理 Promise 拒绝: ' + (reason && reason.stack ? reason.stack : String(reason)));
  describeDeath('unhandledRejection');
  process.exit(1);
});
process.on('exit', (code) => {
  log('watchdog 进程退出 code=' + code + ' uptime=' + Math.round(process.uptime()) + 's');
  writeHeartbeat();
  removePidFile();
});
setInterval(writeHeartbeat, HEARTBEAT_INTERVAL_MS).unref();
