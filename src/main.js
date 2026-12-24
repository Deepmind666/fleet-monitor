'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const { isIP } = require('net');
const hostForUrl = (host) => isIP(host) === 6 ? '[' + host + ']' : host;
const http = require('http');
const os = require('os');
const crypto = require('crypto');

const APP_NAME = 'Fleet Monitor';
app.setPath('userData', process.env.FLEET_USER_DATA_DIR || path.join(app.getPath('appData'), 'Fleet Monitor OSS'));
const APP_ICON = path.join(__dirname, 'assets', 'icon.png');
const DEFAULT_PORT = 9111;

// ------------------------------------------------------------------ 配置
const configPath = () => path.join(app.getPath('userData'), 'config.json');
let CONFIG = null;

// 界面缩放：Ctrl+滚轮 / Ctrl+= / Ctrl+- 调整，按倍数存进 config.json，重启后保持
const ZOOM_MIN = 0.6;
const ZOOM_MAX = 2.5;
function clampZoom(z) {
  const v = Number(z);
  if (!Number.isFinite(v)) return 1;
  return Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, v)) * 100) / 100;
}

function loadConfig() {
  try {
    const raw = fs.readFileSync(configPath(), 'utf8');
    CONFIG = Object.assign({ port: DEFAULT_PORT, interval: 1500, machines: [], launchAtLogin: false, autoDiscover: false, zoom: 1, apiPort: DEFAULT_PORT + 1 }, JSON.parse(raw));
  } catch (_) {
    CONFIG = {
      token: crypto.randomBytes(16).toString('hex'),
      port: DEFAULT_PORT,
      interval: 1500,
      machines: [],
      launchAtLogin: false,
      autoDiscover: false,
      zoom: 1,
      apiPort: DEFAULT_PORT + 1,
    };
  }
  CONFIG.zoom = clampZoom(CONFIG.zoom);
  if (CONFIG.autoDiscover === undefined) CONFIG.autoDiscover = false;
  if (!/^[a-f0-9]{32}$/i.test(CONFIG.token || '')) CONFIG.token = crypto.randomBytes(16).toString('hex');
  if (!Array.isArray(CONFIG.machines)) CONFIG.machines = [];
  saveConfig();
  return CONFIG;
}
let MAIN_WIN = null;
function publicConfig() {
  return {
    token: CONFIG.token, port: CONFIG.port, interval: CONFIG.interval,
    machines: CONFIG.machines, launchAtLogin: CONFIG.launchAtLogin,
    autoDiscover: CONFIG.autoDiscover !== false, agentPath: localAgentPath(),
    zoom: CONFIG.zoom, apiPort: apiPort(),
  };
}
function saveConfig() {
  try { fs.writeFileSync(configPath(), JSON.stringify(CONFIG, null, 2)); } catch (e) { console.error('保存配置失败', e); }
  // 主进程侧（自动发现等）改动配置后回推给界面，避免渲染层用旧副本覆盖
  try { if (MAIN_WIN && !MAIN_WIN.isDestroyed()) MAIN_WIN.webContents.send('config:changed', publicConfig()); } catch (_) {}
}

// ------------------------------------------------------------------ 本地探针
let agentInproc = null; // 进程内直连（本机轮询优先走这里，不依赖回环 TCP）
let agentPort = DEFAULT_PORT;

function localAgentPath() {
  return path.join(app.getPath('userData'), 'fleet-agent.js');
}
function deployLocalAgent() {
  try {
    const dest = localAgentPath();
    fs.copyFileSync(path.join(__dirname, 'agent.js'), dest);
    return dest;
  } catch (e) { console.error('部署本地探针失败', e); return path.join(__dirname, 'agent.js'); }
}

/** 判断某台机器是不是本机 */
function isLocalMachine(m) {
  try {
    const host = String(os.hostname() || '').toLowerCase().split('.')[0];
    // 回环地址只有在「端口就是本机探针端口」时才算本机；
    // 其余端口是 SSH 隧道出口（如 127.0.0.1:9113 转发到远程 9111），
    // 否则隧道机器会被当成控制台自己，卡片填的全是控制台数据。
    if (localAddresses().includes(m.ip)) {
      const isLoop = /^127\./.test(String(m.ip)) || m.ip === '::1';
      if (!isLoop) return true;
      const p = Number(m.port || CONFIG.port);
      return p === Number(CONFIG.port);
    }
    if (host && m.name && m.name.toLowerCase().split('.')[0] === host) return true;
  } catch (_) {}
  return false;
}

async function startLocalAgent() {
  agentPort = CONFIG.port || DEFAULT_PORT;
  const script = deployLocalAgent();
  // 1) 进程内加载：本机数据零网络开销、不受代理/防火墙影响
  try {
    delete require.cache[require.resolve(script)];
    agentInproc = require(script);
    agentInproc.start({ token: CONFIG.token });
    console.log('[main] 本地探针（进程内）已就绪');
  } catch (e) {
    agentInproc = null;
    console.error('[main] 进程内探针加载失败，将仅用 HTTP: ' + e.message);
  }
}

/** 直连 HTTP 客户端：绕过系统/环境代理，内网探针通信绝不走代理 */
function httpRequest(method, url, { headers = {}, body = null, timeout = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    try {
      const u = new URL(url);
      const req = http.request({
        hostname: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || 80, path: u.pathname + u.search, method,
        headers: Object.assign({}, headers, body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}),
      }, (res) => {
        res.on('error', reject);
        res.on('aborted', () => reject(new Error('采集响应中断')));
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      });
      const deadline = setTimeout(() => req.destroy(new Error('请求超时 ' + timeout + 'ms')), timeout);
      req.once('close', () => clearTimeout(deadline));
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    } catch (e) { reject(e); }
  });
}
async function httpJson(method, url, opts) {
  const r = await httpRequest(method, url, opts);
  let json = null;
  try { json = JSON.parse(r.text); } catch (_) {}
  return { ok: r.ok, status: r.status, json };
}

/** ICMP 探测：能 ping 通说明 Tailscale 链路正常，只是端口不通 */
function pingOnce(ip) {
  const args = process.platform === 'win32' ? ['-n', '1', '-w', '1500', ip] : ['-c', '1', '-W', '2', ip];
  return new Promise((resolve) => {
    try {
      execFile('ping', args, { timeout: 5000, windowsHide: true }, (err, stdout) => {
        const s = String(stdout || '');
        resolve(!err && /(ttl|TTL)=|time[<=]/.test(s) ? true : false);
      });
    } catch (_) { resolve(false); }
  });
}

/** 读取本机 Tailscale 状态（进程内优先，其次 HTTP，最后直接调 CLI，与发现逻辑同源） */
// ------------------------------------------------------------------ 自动发现
const TS_STATUS = new Map(); // ip -> { online, os, ts, name, lastSeen }

/** 从本机 tailscale status 自动纳管设备（默认只纳管电脑，忽略手机/平板） */
async function autoDiscover() {
  const j = await tailscaleJson();
  if (!j) return { ok: false, added: 0, updated: 0 };
  const peers = [];
  if (j.Self) peers.push(j.Self);
  Object.keys(j.Peer || {}).forEach((k) => peers.push(j.Peer[k]));
  let added = 0, updated = 0;
  peers.forEach((p) => {
    const ips = [].concat(p.TailscaleIPs || [], p.Addresses || []).map((x) => String(x).split('/')[0]);
    const ip = ips.find((x) => x.indexOf('100.') === 0) || ips[0];
    const dns = String(p.DNSName || '').replace(/\.$/, '');
    if (!ip) return;
    const os = String(p.OS || p.os || '');
    const isComputer = /windows|macos|darwin|linux/i.test(os);
    const online = p.Online === undefined ? true : !!p.Online;
    const name = String(p.HostName || p.DNSName || '').replace(/\..*$/, '');
    const status = { online, os, ts: p.ClientVersion || '', name, lastSeen: p.LastSeen || null };
    for (const address of [...ips, dns].filter(Boolean)) TS_STATUS.set(address, status);
    if (!isComputer) return; // 手机/平板只记录状态，不加入监控列表
    let m = (CONFIG.machines || []).find((x) => x.ip === ip || (dns && x.ip === dns));
    if (!m) {
      if (CONFIG.autoDiscover === false) return;
      // 只纳管在线、或 7 天内活跃过的设备，避免把长期弃用的旧机器塞进列表
      const seen = p.LastSeen ? Date.parse(p.LastSeen) : 0;
      if (!online && (!seen || Date.now() - seen > 7 * 24 * 3600 * 1000)) return;
      CONFIG.machines.push({
        id: 'ts' + Date.now().toString(36) + Math.floor(Math.random() * 999),
        name: name || ip, ip: p === j.Self ? ip : dns || ip, os: os || '', ts: p.ClientVersion || '',
        port: CONFIG.port, enabled: true, managed: false,
      });
      added++;
      return;
    }
    if (os && (!m.os || m.os !== os)) { m.os = os; updated++; }
    if (p.ClientVersion && m.ts !== p.ClientVersion) { m.ts = p.ClientVersion; updated++; }
    if (name && (!m.name || m.name === 'new-machine' || m.name === ip || m.name === 'new-machine')) { m.name = name; updated++; }
  });
  if (added || updated) saveConfig();
  else { try { if (MAIN_WIN && !MAIN_WIN.isDestroyed()) MAIN_WIN.webContents.send('config:changed', publicConfig()); } catch (_) {} }
  return { ok: true, added, updated };
}

async function tailscaleJson() {
  try {
    if (agentInproc) {
      const j = await Promise.race([
        Promise.resolve(agentInproc.tailscale()),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 9000)),
      ]);
      if (j && !j.error) return j;
    }
  } catch (_) {}
  try {
    const r = await httpJson('GET', 'http://127.0.0.1:' + agentPort + '/tailscale', {
      headers: { 'x-fleet-token': String(CONFIG.token) }, timeout: 8000,
    });
    if (r.json && !r.json.error) return r.json;
  } catch (_) {}
  return null;
}

async function checkHealth(ip, port, timeout = 2500) {
  try {
    const r = await httpJson('GET', 'http://' + hostForUrl(ip) + ':' + port + '/health', { timeout, headers: { 'x-fleet-token': CONFIG.token } });
    return r.ok ? r.json : null;
  } catch (_) { return null; }
}

// ------------------------------------------------------------------ 轮询状态
const STATE = new Map(); // id -> { online, latency, data, error, history }
const HISTORY_LEN = 90;

function ensureState(id) {
  if (!STATE.has(id)) {
    STATE.set(id, { id, online: false, latency: 0, data: null, error: null, lastSeen: 0, history: { cpu: [], mem: [], pressure: [], netUp: [], netDown: [] } });
  }
  return STATE.get(id);
}
function pushHistory(h, key, v) {
  const arr = h[key];
  arr.push(v);
  if (arr.length > HISTORY_LEN) arr.shift();
}

/** 本机机器直接走 127.0.0.1，避免 Tailscale 接口/防火墙的干扰 */
function targetHost(m) {
  try {
    if (localAddresses().includes(m.ip)) return '127.0.0.1';
    // 注意：isLocalMachine 修复后只会对真正的本机返回 true；
    // 原来这里还有一条「机器上报的 hostname == 它自己的配置名 → 127.0.0.1」，
    // 会把所有命名正确的远程机器都打到本机回环，属于同一根因，已删。
    if (isLocalMachine(m)) return '127.0.0.1';
  } catch (_) {}
  return m.ip;
}

/** 取某台机器的「谁在用」（按用户汇总）；旧探针没有 /users 时返回 null */
async function fetchUsers(m, route) {
  try {
    if (agentInproc && isLocalMachine(m) && agentInproc.users) {
      const u = await Promise.race([
        Promise.resolve(agentInproc.users()),
        new Promise((_, rej) => setTimeout(() => rej(new Error('users 超时')), 12000)),
      ]);
      return u || null;
    }
    const r = await httpJson('GET', 'http://' + hostForUrl(route?.host || targetHost(m)) + ':' + (route?.port || m.port || CONFIG.port) + '/users', {
      headers: { 'x-fleet-token': String(CONFIG.token) },
      timeout: 12000,
    });
    return r.ok && r.json ? r.json : null;
  } catch (_) {
    return null;
  }
}

// ------------------------------------------------------------------ 反向推送
// 有些机器挡住了一切入站连接（macOS Shields up / 防火墙），控制台连不进去。
// 那台机器的探针会把快照 POST 到本 App 的 /push，这里缓存起来，直连失败时顶上。
const PUSHED = new Map(); // id -> { id, host, ips, platform, t, metrics, users, at }
const PUSH_FRESH_MS = 20000;
const STALE_MS = 60000;

function storePush(body) {
  const id = String((body && (body.id || body.host)) || '').trim();
  if (!id) return null;
  const rec = {
    id,
    host: String((body && body.host) || ''),
    ips: Array.isArray(body && body.ips) ? body.ips.map(String) : [],
    platform: String((body && body.platform) || ''),
    t: Number(body && body.t) || Date.now(),
    metrics: (body && body.metrics) || null,
    users: (body && body.users) || null,
    at: Date.now(),
  };
  PUSHED.set(id, rec);
  for (const [k, v] of PUSHED) { if (Date.now() - v.at > PUSH_FRESH_MS * 10) PUSHED.delete(k); }
  return rec;
}

const normName = (s) => String(s || '').toLowerCase().replace(/\..*$/, '').replace(/[^a-z0-9]/g, '');

/** 找到与这台机器匹配、且仍然新鲜的推送快照（先按 IP 匹配，再按主机名/id） */
function pushedFor(m) {
  const now = Date.now();
  const name = normName(m.name);
  let hit = null;
  for (const rec of PUSHED.values()) {
    if (now - rec.at > PUSH_FRESH_MS) continue;
    if (rec.id === m.id) return rec;
    if (rec.ips.includes(String(m.ip)) && !localAddresses().includes(m.ip)) return rec;
    if (name && (normName(rec.id) === name || normName(rec.host) === name) && (!hit || hit.at < rec.at)) hit = rec;
  }
  return hit;
}

function probeRoutes(m, st) {
  const primary = { host: targetHost(m), port: Number(m.port || CONFIG.port) };
  const backup = { host: String(m.backupHost || '').trim(), port: Number(m.backupPort || CONFIG.port) };
  const routes = backup.host && (backup.host !== primary.host || backup.port !== primary.port)
    ? [primary, backup] : [primary];
  if (st.source === 'backup' && routes.length === 2) routes.reverse();
  return routes;
}

async function readMetrics(m, st) {
  let error;
  for (const route of probeRoutes(m, st)) {
    const backup = route.host !== targetHost(m) || route.port !== Number(m.port || CONFIG.port);
    try {
      const r = await httpJson('GET', 'http://' + hostForUrl(route.host) + ':' + route.port + '/metrics', {
        headers: { 'x-fleet-token': String(CONFIG.token) },
        timeout: m.backupHost ? 12000 : 25000,
      });
      if (!r.ok || !r.json?.sys || !r.json?.cpu || !r.json?.mem) throw new Error('探针 HTTP ' + r.status);
      st.route = route;
      st.source = backup ? 'backup' : 'direct';
      return r.json;
    } catch (e) {
      error = e;
    }
  }
  throw error;
}

async function pollOne(m) {
  const st = ensureState(m.id);
  if (!m.ip) return st;
  const t0 = Date.now();
  // 有新鲜的推送快照就直接用：这类机器本来就连不进去，等直连超时只是白等
  const pushed = pushedFor(m);
  if (pushed && pushed.metrics) {
    if (st.source === 'push' && st.lastSeen === pushed.at) return st;
    st.online = true; st.data = pushed.metrics; st.error = null; st.lastSeen = pushed.at;
    st.latency = 0; st.source = 'push';
    st.users = pushed.users || st.users || null;
    st.usersAt = Date.now();
    pushHistory(st.history, 'cpu', pushed.metrics.cpu ? pushed.metrics.cpu.total : 0);
    pushHistory(st.history, 'pressure', pushed.metrics.mem?.pressure || null);
    pushHistory(st.history, 'mem', pushed.metrics.mem ? pushed.metrics.mem.pct : 0);
    pushHistory(st.history, 'netUp', pushed.metrics.net ? pushed.metrics.net.up : 0);
    pushHistory(st.history, 'netDown', pushed.metrics.net ? pushed.metrics.net.down : 0);
    return st;
  }
  try {
    let data;
    if (agentInproc && isLocalMachine(m)) {
      data = await Promise.race([
        Promise.resolve(agentInproc.metrics()),
        // 实测：繁忙机器一次 /metrics 要 7.5~9.4s（进程采样+CPU 采样），原来 9s 会被误判离线。
        new Promise((_, rej) => setTimeout(() => rej(new Error('本地采样超时')), 25000)),
      ]);
      st.source = 'direct';
    } else {
      data = await readMetrics(m, st);
    }
    st.online = true; st.data = data; st.error = null; st.lastSeen = Date.now();
    st.latency = Date.now() - t0;
    pushHistory(st.history, 'cpu', data.cpu ? data.cpu.total : 0);
    pushHistory(st.history, 'pressure', data.mem?.pressure || null);
    pushHistory(st.history, 'mem', data.mem ? data.mem.pct : 0);
    pushHistory(st.history, 'netUp', data.net ? data.net.up : 0);
    pushHistory(st.history, 'netDown', data.net ? data.net.down : 0);
    // 「谁在用」比指标贵（要跑 ps/who），每台 20 秒取一次即可，失败不影响主数据
    if (!st.usersAt || Date.now() - st.usersAt >= 20000) {
      st.usersAt = Date.now();
      fetchUsers(m, st.route).then((u) => { if (u) { st.users = u; } }).catch(() => {});
    }
  } catch (e) {
    st.online = false; st.error = String((e && e.message) || e); st.latency = 0;
    if (!st._errLogged || Date.now() - st._errLogged > 15000) { st._errLogged = Date.now(); console.error('[poll] ' + m.name + ' (' + hostForUrl(targetHost(m)) + ':' + (m.port || CONFIG.port) + ') ' + st.error); }
  }
  return st;
}

let pollTimer = null;
let pushTimer = null;
const pollInflight = new Map();
function pollMachine(m) {
  if (!pollInflight.has(m.id)) {
    pollInflight.set(m.id, pollOne(m).finally(() => pollInflight.delete(m.id)));
  }
  return pollInflight.get(m.id);
}
function startPolling(win) {
  const sweep = () => {
    (CONFIG.machines || []).filter((m) => m.enabled !== false).forEach((m) => { pollMachine(m).catch(() => {}); });
  };
  if (pollTimer) clearInterval(pollTimer);
  if (pushTimer) clearInterval(pushTimer);
  sweep();
  const every = Math.max(800, CONFIG.interval || 1500);
  pollTimer = setInterval(sweep, every);
  pushTimer = setInterval(() => {
    try { if (win && !win.isDestroyed()) win.webContents.send('state:update', serializeState()); } catch (_) {}
  }, every);
}

function serializeState() {
  const out = [];
  (CONFIG.machines || []).forEach((m) => {
    const st = ensureState(m.id);
    out.push({
      id: m.id, name: m.name, ip: m.ip, os: m.os, ts: m.ts,
      port: m.port || CONFIG.port, enabled: m.enabled !== false,
      // 「本机」徽标：数据来源主机名 == 控制台主机名，或 IP 属于本机地址。
      // 原来误用 m.name 与数据主机名前缀比较（远程机恒真），本机徽标会标错。
      // 回环地址只在端口等于本机探针端口时才算本机，否则那是 SSH 隧道出口。
      isLocal: isLocalMachine(m),
      stale: !st.online && !!st.lastSeen && Date.now() - st.lastSeen < STALE_MS,
      online: st.online, latency: st.latency, error: st.error, lastSeen: st.lastSeen,
      tsOnline: (TS_STATUS.get(m.ip) || {}).online, tsLastSeen: (TS_STATUS.get(m.ip) || {}).lastSeen || null,
      data: st.data, history: st.history, gpuName: m.gpuName || '',
      managed: m.managed !== false,
      users: st.users || null,
      source: st.source || 'direct',
    });
  });
  return { ts: Date.now(), interval: CONFIG.interval, machines: out, autoDiscover: CONFIG.autoDiscover !== false };
}

// ------------------------------------------------------------------ 手机接口
// 手机端只拉一个 /fleet/state 就能拿到控制台已经在轮询的全部机器数据：
// 手机通过控制台读取指标，不必逐台连接。
let API_SERVER = null;
function apiPort() { return Number(CONFIG.apiPort) || (Number(CONFIG.port) || DEFAULT_PORT) + 1; }

function startApiServer() {
  if (API_SERVER) return;
  const port = apiPort();
  API_SERVER = http.createServer(async (req, res) => {
    const reply = (code, obj) => {
      const body = Buffer.from(JSON.stringify(obj));
      res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': body.length,
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'x-fleet-token,authorization,content-type',
        'Access-Control-Allow-Methods': 'GET,OPTIONS',
        'Cache-Control': 'no-store',
      });
      res.end(body);
    };
    try {
      if (req.method === 'OPTIONS') return reply(204, {});
      const token = String(req.headers['x-fleet-token'] || '');
      if (!token || token !== String(CONFIG.token)) return reply(401, { error: 'unauthorized' });
      const u = new URL(req.url || '/', 'http://localhost');
      const p = u.pathname;
      if (p === '/fleet/state') return reply(200, serializeState());
      if (p === '/fleet/health') {
        return reply(200, { ok: true, host: os.hostname(), app: app.getVersion(), machines: (CONFIG.machines || []).length, apiPort: port });
      }
      // 手机看某台机器的进程：由控制台代取（控制台能到内网，手机不一定能）
      if (p === '/fleet/processes') {
        const id = String(u.searchParams.get('id') || '');
        const limit = Math.min(300, Math.max(10, Number(u.searchParams.get('limit')) || 60));
        const m = (CONFIG.machines || []).find((x) => x.id === id);
        if (!m) return reply(404, { error: 'unknown machine' });
        if (agentInproc && isLocalMachine(m)) return reply(200, await agentInproc.processes(limit));
        try {
          // 探针在忙时第一次采样可能拿到空列表（ps 超时被吞掉），空结果重试一次
          let out = null;
          for (let attempt = 0; attempt < 2; attempt++) {
            const r = await httpJson('GET', 'http://' + hostForUrl(STATE.get(m.id)?.route?.host || targetHost(m)) + ':' + (STATE.get(m.id)?.route?.port || m.port || CONFIG.port) + '/processes?limit=' + limit, {
              headers: { 'x-fleet-token': String(CONFIG.token) }, timeout: 15000,
            });
            if (!r.ok || !r.json) return reply(502, { error: 'HTTP ' + r.status });
            out = r.json;
            if (out && out.count) break;
            await new Promise((res2) => setTimeout(res2, 700));
          }
          return reply(200, out);
        } catch (e) {
          return reply(502, { error: String((e && e.message) || e) });
        }
      }
      // 反向推送：被监控机器连不进来时，由它主动把快照 POST 到这里
      if (p === '/push' && req.method === 'POST') {
        let body = '';
        for await (const chunk of req) body += chunk;
        let rec = null;
        try { rec = JSON.parse(body || '{}'); } catch (_) {}
        const saved = storePush(rec);
        if (!saved) return reply(400, { error: 'need id or host' });
        return reply(200, { ok: true, id: saved.id, age: 0 });
      }
      if (p === '/pushed') {
        const now = Date.now();
        return reply(200, {
          list: Array.from(PUSHED.values()).map((x) => ({
            id: x.id, host: x.host, ips: x.ips, platform: x.platform, t: x.t,
            age: now - x.at, lastKnown: x.metrics ? { cpu: x.metrics.cpu && x.metrics.cpu.total, mem: x.metrics.mem && x.metrics.mem.pct } : null,
          })),
        });
      }
      return reply(404, { error: 'not found' });
    } catch (e) {
      try { reply(500, { error: String((e && e.message) || e) }); } catch (_) {}
    }
  });
  API_SERVER.on('error', (e) => console.error('[main] 手机接口监听 ' + port + ' 失败: ' + e.message));
  API_SERVER.listen(port, '0.0.0.0', () => console.log('[main] 手机接口 http://0.0.0.0:' + port + '/fleet/state'));
}

let _localIps = null;
function localAddresses() {
  if (_localIps) return _localIps;
  const os = require('os');
  const set = new Set();
  Object.values(os.networkInterfaces()).forEach((arr) => (arr || []).forEach((i) => set.add(i.address)));
  _localIps = Array.from(set);
  setTimeout(() => { _localIps = null; }, 60000);
  return _localIps;
}

// ------------------------------------------------------------------ Tailscale 发现
async function tailscaleDiscover() {
  // 1) 通过本地探针（进程内优先）
  try {
    if (agentInproc) {
      const j = await Promise.race([
        Promise.resolve(agentInproc.tailscale()),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 9000)),
      ]);
      if (j && !j.error) return normalizeTailscale(j);
    }
  } catch (_) {}
  try {
    const r = await httpJson('GET', 'http://127.0.0.1:' + agentPort + '/tailscale', {
      headers: { 'x-fleet-token': String(CONFIG.token) }, timeout: 8000,
    });
    if (r.json && !r.json.error) return normalizeTailscale(r.json);
  } catch (_) {}
  // 2) 直接调用 CLI
  const candidates = [];
  if (process.platform === 'win32') candidates.push('C:\\Program Files\\Tailscale\\tailscale.exe');
  if (process.platform === 'darwin') candidates.push('/Applications/Tailscale.app/Contents/MacOS/Tailscale');
  candidates.push('tailscale');
  for (const bin of candidates) {
    const out = await new Promise((resolve) => {
      try {
        execFile(bin, ['status', '--json'], { timeout: 8000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => resolve(err ? null : String(stdout)));
      } catch (_) { resolve(null); }
    });
    if (!out) continue;
    try { return normalizeTailscale(JSON.parse(out)); } catch (_) {}
  }
  return { ok: false, error: '未找到 Tailscale CLI 或本地探针' };
}

function normalizeTailscale(j) {
  const peers = [];
  const self = j.Self || j.self || null;
  if (self) peers.push(mapNode(self, true));
  const peersObj = j.Peer || j.peers || {};
  Object.keys(peersObj).forEach((k) => peers.push(mapNode(peersObj[k], false)));
  return { ok: true, peers: peers.filter(Boolean) };
}
function mapNode(n, isSelf) {
  if (!n) return null;
  const ips = n.TailscaleIPs || n.tailscaleIPs || n.Addresses || [];
  const ip = Array.isArray(ips) ? ips.find((x) => String(x).startsWith('100.')) || ips[0] : null;
  if (!ip) return null;
  return {
    name: (n.HostName || n.hostName || n.DNSName || '').replace(/\..*$/, ''),
    dns: n.DNSName || n.dnsName || '',
    ip: String(ip).split('/')[0],
    os: n.OS || n.os || '',
    online: n.Online !== undefined ? !!n.Online : true,
    isSelf,
    ts: n.ClientVersion || '',
    lastSeen: n.LastSeen || null,
  };
}

// ------------------------------------------------------------------ IPC
function registerIpc(win) {
  ipcMain.handle('config:get', () => publicConfig());

  ipcMain.handle('config:save', (_e, patch) => {
    if (!patch) return CONFIG;
    if (patch.token !== undefined && !/^[a-f0-9]{32}$/i.test(patch.token)) return { ok: false, error: '令牌须为 32 位十六进制字符' };
    ['token', 'port', 'interval', 'machines', 'autoDiscover'].forEach((k) => { if (patch[k] !== undefined) CONFIG[k] = patch[k]; });
    // 界面上手动增删改出来的机器都算「自己加的」：即使暂时离线也留在总览里
    (CONFIG.machines || []).forEach((m) => { if (m.managed === undefined) m.managed = true; });
    if (patch.token) agentInproc?.start({ token: CONFIG.token });
    saveConfig();
    startPolling(win);
    return { ok: true };
  });

  ipcMain.handle('config:autolaunch', (_e, on) => {
    CONFIG.launchAtLogin = !!on; saveConfig();
    try { app.setLoginItemSettings({ openAtLogin: !!on, path: process.execPath }); } catch (_) {}
    return { ok: true };
  });

  ipcMain.handle('state:get', () => serializeState());
  ipcMain.handle('poll:now', async () => { await Promise.all((CONFIG.machines || []).filter((m) => m.enabled !== false).map(pollMachine)); return serializeState(); });

  ipcMain.handle('machine:test', async (_e, m) => {
    if (!m.ip) return { ok: false, error: '请填写组网地址或 DNS' };
    if (agentInproc && isLocalMachine(m)) return { ok: true, info: agentInproc.health() };
    let h;
    for (const route of probeRoutes(m, ensureState(m.id))) {
      h = await checkHealth(route.host, route.port, 3000);
      if (h) break;
    }
    return h ? { ok: true, info: h } : { ok: false, error: '连接失败，请检查组网、地址、令牌与探针' };
  });

  // 逐机诊断：Tailscale 在线 → ICMP → 端口 → 给出对症修复命令
  ipcMain.handle('machine:diag', async (_e, m) => {
    const port = m.port || CONFIG.port;
    const res = { name: m.name, ip: m.ip, port, tsOnline: null, tsNote: '', ping: null, health: null, healthErr: '', advice: '', fix: '' };
    // 1) Tailscale 视角
    try {
      const j = await tailscaleJson();
      if (j) {
        const peers = [];
        if (j.Self) peers.push(j.Self);
        Object.keys(j.Peer || {}).forEach((k) => peers.push(j.Peer[k]));
        const hit = peers.find((p) => {
          const ips = [].concat(p.TailscaleIPs || [], p.Addresses || []).map((x) => String(x).split('/')[0]);
          return ips.indexOf(m.ip) >= 0;
        });
        if (!hit) { res.tsOnline = null; res.tsNote = 'Tailscale 列表里没有这个 IP（可能 IP 变了，用「Tailscale 发现」重新导入）'; }
        else {
          res.tsOnline = hit.Online === undefined ? true : !!hit.Online;
          const rel = hit.Relay || hit.CurAddr ? '' : '';
          res.tsNote = (hit.OS ? hit.OS + ' · ' : '') + (res.tsOnline ? '在线' + (hit.LastSeen ? '' : '') : '离线') + rel;
          if (hit.LastSeen && !res.tsOnline) res.tsNote += '（最后在线 ' + String(hit.LastSeen).replace('T', ' ').slice(0, 19) + '）';
        }
      } else { res.tsNote = '读不到本机 Tailscale 状态'; }
    } catch (_) {}
    // 2) ICMP
    res.ping = await pingOnce(m.ip);
    // 3) 端口 /health
    try {
      const h = await checkHealth(targetHost(m), port, 2500);
      res.health = !!h;
      if (h) res.healthNote = '探针已响应：' + (h.host || '') + ' v' + (h.version || '');
    } catch (e) { res.health = false; res.healthErr = String((e && e.message) || e); }
    // 4) 结论与修复
    if (res.health) {
      res.advice = '这台机器的探针是通的。若总览仍显示离线，请点「立即刷新」或检查令牌是否一致。';
    } else if (res.tsOnline === false) {
      res.advice = 'Tailscale 显示这台机器离线，请检查目标机是否已连接同一组网。';
    } else if (res.ping === false) {
      res.advice = '未收到探针响应。请检查目标地址、Tailscale 或 ZeroTier 连接，以及探针和防火墙。';
    } else {
      res.advice = '网络可达，但 ' + port + ' 端口无响应 —— 这台机器还没运行探针，或被系统防火墙拦住了入站连接。';

    }
    return res;
  });

  ipcMain.handle('processes:get', async (_e, id) => {
    const m = (CONFIG.machines || []).find((x) => x.id === id);
    if (!m) return { list: [], count: 0 };
    try {
      if (agentInproc && isLocalMachine(m)) {
        return await Promise.race([
          Promise.resolve(agentInproc.processes(300)),
          new Promise((_, rej) => setTimeout(() => rej(new Error('本地采样超时')), 12000)),
        ]);
      }
      const r = await httpJson('GET', 'http://' + hostForUrl(STATE.get(m.id)?.route?.host || targetHost(m)) + ':' + (STATE.get(m.id)?.route?.port || m.port || CONFIG.port) + '/processes?limit=300', {
        headers: { 'x-fleet-token': String(CONFIG.token) }, timeout: 12000,
      });
      if (!r.ok || !r.json) throw new Error('HTTP ' + r.status);
      return r.json;
    } catch (e) { return { list: [], count: 0, error: String((e && e.message) || e) }; }
  });

  ipcMain.handle('tailscale:discover', () => tailscaleDiscover());

  ipcMain.handle('agent:export', async () => {
    const r = await dialog.showSaveDialog(win, {
      title: '导出探针文件', defaultPath: path.join(app.getPath('desktop'), 'fleet-agent.js'),
      filters: [{ name: 'JavaScript', extensions: ['js'] }],
    });
    if (r.canceled || !r.filePath) return { ok: false };
    try { fs.copyFileSync(path.join(__dirname, 'agent.js'), r.filePath); return { ok: true, path: r.filePath }; }
    catch (e) { return { ok: false, error: String(e.message) }; }
  });

  ipcMain.handle('agent:reveal', () => { try { shell.showItemInFolder(localAgentPath()); } catch (_) {} return { ok: true }; });

  ipcMain.handle('win:min', () => win.minimize());
  ipcMain.handle('win:max', () => (win.isMaximized() ? win.unmaximize() : win.maximize()));
  ipcMain.handle('win:close', () => win.close());
  ipcMain.handle('win:isMax', () => win.isMaximized());

  // 界面缩放（Ctrl+滚轮 / Ctrl+= / Ctrl+- / Ctrl+0），倍数持久化到 config.json
  ipcMain.handle('zoom:get', () => clampZoom(CONFIG.zoom));
  ipcMain.handle('zoom:set', (_e, z) => {
    const v = clampZoom(z);
    CONFIG.zoom = v;
    saveConfig();
    try { if (win && !win.isDestroyed()) win.webContents.setZoomFactor(v); } catch (_) {}
    return v;
  });
}

// ------------------------------------------------------------------ 窗口
function createWindow() {
  const win = new BrowserWindow({
    width: 1360, height: 880, minWidth: 1060, minHeight: 700,
    frame: false, backgroundColor: '#0a0e16', show: false,
    title: APP_NAME,
    icon: APP_ICON,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, spellcheck: false,
    },
  });
  win.once('ready-to-show', () => win.show());
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // 恢复上次的缩放倍数；必须等页面加载完再设，否则会被导航重置
  win.webContents.once('did-finish-load', () => {
    try { win.webContents.setZoomFactor(clampZoom(CONFIG.zoom)); } catch (_) {}
    // 旧版本可能把「每核占用」记成关闭；这里一次性纠正，避免当前窗口看起来像数据消失
    try {
      win.webContents.executeJavaScript(
        "(function(){try{if(localStorage.getItem('fleet.perCore')!=='1'){localStorage.setItem('fleet.perCore','1');location.reload();}}catch(_){}})()",
        true
      ).catch(() => {});
    } catch (_) {}
  });
  registerIpc(win);
  // 调试用：设置环境变量 FLEET_SHOT=<png路径> 可在启动 5 秒后自动截图
  // 配合 FLEET_SHOT_JS=<js> 可在截图前先执行一段页面脚本（用于截取展开态等交互后的界面）
  if (process.env.FLEET_SHOT) {
    setTimeout(async () => {
      if (process.env.FLEET_SHOT_JS) {
        try {
          const r = await win.webContents.executeJavaScript(process.env.FLEET_SHOT_JS, true);
          if (r !== undefined && r !== null) {
            console.log('[shot-js]', typeof r === 'string' ? r : JSON.stringify(r));
          }
        } catch (e) { console.log('[shot-js error]', String((e && e.message) || e)); }
        await new Promise((r) => setTimeout(r, 900));
      }
      try { const img = await win.capturePage(); fs.writeFileSync(process.env.FLEET_SHOT, img.toPNG()); } catch (_) {}
    }, Number(process.env.FLEET_SHOT_DELAY) || 5000);
  }
  win.on('maximize', () => win.webContents.send('win:state', true));
  win.on('unmaximize', () => win.webContents.send('win:state', false));
  return win;
}

app.whenReady().then(async () => {
  // 任务栏分组与图标使用本应用独立的 AppUserModelID，避免与其它 Electron 应用（如 Moonlight）混用图标
  try { app.setAppUserModelId('com.fleetmonitor.app'); } catch (_) {}
  loadConfig();
  try { app.setLoginItemSettings({ openAtLogin: !!CONFIG.launchAtLogin, path: process.execPath }); } catch (_) {}
  const win = createWindow();
  MAIN_WIN = win;
  await startLocalAgent();
  startApiServer();
  // 开机自动纳管 Tailscale 里的其它电脑，之后每 5 分钟刷新一次
  autoDiscover().then((r) => console.log('[main] Tailscale 自动发现：新增 ' + r.added + ' 台，更新 ' + r.updated + ' 台'))
    .catch((e) => console.log('[main] 自动发现失败: ' + e.message));
  setInterval(() => { autoDiscover().catch(() => {}); }, 5 * 60 * 1000);
  startPolling(win);
  Menu.setApplicationMenu(null);
});

function cleanup() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  if (pushTimer) { clearInterval(pushTimer); pushTimer = null; }
  if (API_SERVER) { try { API_SERVER.close(); } catch (_) {} API_SERVER = null; }
}
app.on('before-quit', cleanup);
app.on('window-all-closed', () => { cleanup(); app.quit(); });
