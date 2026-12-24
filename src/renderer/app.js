'use strict';
/* Fleet Monitor 渲染层：离线可用（无 Electron 时自动使用演示数据） */
const API = window.fleet || null;
const DEMO = !API;

const $ = (s, r) => (r || document).querySelector(s);
const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
const clamp = (n, a, b) => Math.max(a, Math.min(b, n));

// 驱动经常报不出区域变体的准确型号（如 RTX 5090 D v2 只报 "RTX 5090"），
// 允许在 config 的 machines[].gpuName 里人工指定显示名，未设置则用探针上报值。
function gpuDisplayName(mid, g) {
  const m = (STATE.machines || []).find((x) => x.id === mid) || (CFG.machines || []).find((x) => x.id === mid);
  return (m && m.gpuName) || (g ? g.name : '');
}
/** 单卡显存占用率；memTotal 为 0（Apple 统一内存、老驱动）时返回 null */
function gpuMemPct(g) { return g && g.memTotal ? clamp((g.memUsed / g.memTotal) * 100, 0, 100) : null; }
/** 显存超过这个量才算“这张卡上有人在用”：1 MB 量级的占用是驱动/桌面自身的开销 */
const GPU_BUSY_BYTES = 512 * 1048576;
function gpuBusy(g) { return (Number(g && g.memUsed) || 0) >= GPU_BUSY_BYTES; }
/** 整机的 GPU 汇总：总显存、有显存占用的卡数、最高利用率 */
function gpuSummary(gpus) {
  const list = gpus || [];
  let used = 0, total = 0, busy = 0, utilMax = null;
  list.forEach((g) => {
    used += Number(g.memUsed) || 0;
    total += Number(g.memTotal) || 0;
    if (gpuBusy(g)) busy++;
    if (g.util != null && Number.isFinite(Number(g.util))) utilMax = utilMax == null ? Number(g.util) : Math.max(utilMax, Number(g.util));
  });
  return { count: list.length, used, total, busy, utilMax, pct: total ? clamp((used / total) * 100, 0, 100) : null };
}
/** 一张卡的占用情况文案：区分「真空闲」「驱动不报进程」「探针版本过旧」 */
function gpuOccupantsText(g) {
  if (!g || !g.memTotal) return '显存由系统统一管理';
  const procs = (g.procs || []).filter((x) => Number(x.mem) > 0);
  if (procs.length) {
    return procs.slice(0, 2).map((x) => gpuProcLabel(x) + ' ' + x.name + ' ' + fmtBytes(x.mem)).join('；') +
      (procs.length > 2 ? ' 等 ' + procs.length + ' 个' : '');
  }
  if (!gpuBusy(g)) return '空闲';
  return Array.isArray(g.procs) ? '进程信息不可用（驱动未提供）' : '老探针不报进程，重新部署探针后可见';
}
/** 显存占用条的告警配色：与其它占用条同一套阈值 */
function memToneClass(p) { return p >= 88 ? ' bad' : p >= 70 ? ' warn' : ''; }
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
/** 容器名里明显的系统词/通用词不能当成人名 */
const CONTAINER_NAME_STOP = new Set(['root', 'daemon', 'bin', 'sys', 'nobody', 'gdm', 'polkitd', 'slurm', 'etcd', 'kb310',
  'job', 'jobs', 'task', 'tasks', 'run', 'runs', 'dev', 'test', 'stage', 'stage5', 'gt', 'v1', 'v2', 'v3',
  'msys', 'model', 'models', 'server', 'service', 'worker', 'workers', 'gpu', 'training', 'infer',
  'inference', 'llm', 'vllm', 'sglang', 'docker']);
/** 机群里常见的人名；容器名里出现这些词时才标成使用人 */
/** 从容器名推导使用人线索：单段容器名直接当线索；多段名字只认机群已知账号 */
function knownHumanNames(m) {
  const out = new Set();
  const add = (x) => {
    const s = String(x || '').toLowerCase().replace(/^.*\\/, '').trim();
    if (s.length >= 2 && s.length <= 12 && /^[a-z][a-z0-9]*$/.test(s) && !CONTAINER_NAME_STOP.has(s)) out.add(s);
  };
  const addMachine = (x) => {
    (((x && x.users && x.users.users) || [])).forEach((u) => add(u && u.user));
    (((x && x.users && x.users.loggedIn) || [])).forEach(add);
    if (x && x.account) add(x.account);
  };
  addMachine(m);
  if (typeof STATE !== 'undefined' && STATE && Array.isArray(STATE.machines)) STATE.machines.forEach(addMachine);
  if (typeof CFG !== 'undefined' && CFG && Array.isArray(CFG.machines)) CFG.machines.forEach(addMachine);
  return out;
}
function containerOwnerHint(name, m) {
  const s = String(name || '').toLowerCase().replace(/^\//, '').trim();
  const parts = s.split(/[-_.]/).filter(Boolean);
  const known = knownHumanNames(m);
  if (parts.length === 1 && parts[0].length >= 2 && parts[0].length <= 12 &&
      /^[a-z][a-z0-9]*$/.test(parts[0]) && !CONTAINER_NAME_STOP.has(parts[0]) && known.has(parts[0])) return parts[0];
  for (const p of parts) {
    if (known.has(p) && p.length >= 2 && p.length <= 12 && /^[a-z][a-z0-9]*$/.test(p)) return p;
  }
  return '';
}
function containerLabel(p) {
  return String((p && (p.container || p.containerName)) || '').trim();
}
function containerOwnerValue(p) {
  return String((p && (p.containerOwner || p.containerUser)) || '').trim();
}
function gpuProcLabel(p) {
  const c = containerLabel(p);
  const owner = containerOwnerValue(p);
  if (c && owner && owner !== c) return owner + ' · 容器 ' + c;
  if (c) return '容器 ' + c;
  return (p && p.user) || '—';
}
function allMachineContainers(m) {
  const rows = [];
  ((m && m.data && m.data.gpu) || []).forEach((g) => {
    (g.procs || []).forEach((p) => {
      const name = containerLabel(p);
      if (name && Number(p.mem) > 0) rows.push({ name, owner: containerOwnerValue(p), mem: Number(p.mem) || 0 });
    });
  });
  return rows;
}
function containerOwnerByName(m) {
  const out = new Map();
  allMachineContainers(m).forEach((x) => { if (x.owner && !out.has(x.name)) out.set(x.name, x.owner); });
  return out;
}
function distinctContainerLabels(m) {
  const map = new Map();
  allMachineContainers(m).forEach((x) => {
    const cur = map.get(x.name) || { mem: 0, owner: '' };
    cur.mem += x.mem;
    if (x.owner) cur.owner = x.owner;
    map.set(x.name, cur);
  });
  return Array.from(map.entries()).sort((a, b) => b[1].mem - a[1].mem).map((x) => x[0]);
}
function containerOwnerForName(name, m) {
  const owners = containerOwnerByName(m);
  return owners.get(name) || containerOwnerHint(name, m);
}
function containerUsageNames(m) {
  const out = [];
  distinctContainerLabels(m).forEach((name) => {
    let label = name;
    const owner = containerOwnerForName(name, m);
    if (owner && owner !== name) label = owner + ' (' + name + ')';
    if (!out.includes(label)) out.push(label);
  });
  return out;
}

/* ------------------------------------------------------------ 格式化 */
function fmtBytes(n) {
  n = Number(n) || 0;
  const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0; while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (i === 0 ? n : n.toFixed(n >= 100 ? 0 : 1)) + ' ' + u[i];
}
function fmtRate(bps) {
  const b = Number(bps) || 0;
  if (b < 1024) return b.toFixed(0) + ' B/s';
  return fmtBytes(b) + '/s';
}
function fmtUptime(sec) {
  sec = Math.max(0, Math.floor(Number(sec) || 0));
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  if (d) return d + ' 天 ' + h + ' 小时';
  if (h) return h + ' 小时 ' + m + ' 分';
  return m + ' 分钟';
}
function fmtEtime(sec) {
  sec = Math.max(0, Math.floor(Number(sec) || 0));
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  if (d) return d + 'd' + h + 'h';
  if (h) return h + 'h' + String(m).padStart(2, '0') + 'm';
  if (m) return m + 'm' + String(s).padStart(2, '0') + 's';
  return s + 's';
}
function pctColor(p) { return p >= 88 ? 'var(--bad)' : p >= 70 ? 'var(--warn)' : p >= 45 ? 'var(--accent2)' : 'var(--ok)'; }
/** 把底层连接错误翻译成人话 */
function shortError(e) {
  const s = String(e || '');
  if (/HTTP 401/.test(s)) return '令牌不一致';
  if (/ECONNREFUSED|ECONNRESET/.test(s)) return '连接被拒（未运行探针）';
  if (/超时|timeout|aborted/i.test(s)) return '连接超时（防火墙拦截）';
  if (/ENOTFOUND|EHOSTUNREACH/.test(s)) return '地址不可达';
  const m = /HTTP (\d+)/.exec(s);
  if (m) return 'HTTP ' + m[1];
  return s.length > 26 ? s.slice(0, 26) + '…' : (s || '无法连接');
}
function hueOf(str) { let h = 0; for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) % 360; return h; }
function iconFor(name) {
  const n = String(name || '?');
  const h = hueOf(n);
  return '<span class="ico" style="background:hsl(' + h + ' 70% 68%)">' + esc(n.slice(0, 1).toUpperCase()) + '</span>';
}
function osIcon(os) { return /windows/i.test(os || '') ? '⊞' : /mac|darwin|ios/i.test(os || '') ? '' : '◎'; }

/* ------------------------------------------------------------ 组件 */
let _uid = 0;
function ringSvg(pct, size, stroke, c1, c2) {
  const id = 'g' + (++_uid);
  const r = (size - stroke) / 2, c = 2 * Math.PI * r, off = c * (1 - clamp(pct, 0, 100) / 100);
  return '<svg width="' + size + '" height="' + size + '" viewBox="0 0 ' + size + ' ' + size + '">' +
    '<defs><linearGradient id="' + id + '" x1="0" y1="0" x2="1" y2="1">' +
    '<stop offset="0%" stop-color="' + c1 + '"/><stop offset="100%" stop-color="' + c2 + '"/></linearGradient></defs>' +
    '<circle cx="' + size / 2 + '" cy="' + size / 2 + '" r="' + r + '" fill="none" stroke="rgba(255,255,255,.08)" stroke-width="' + stroke + '"/>' +
    '<circle cx="' + size / 2 + '" cy="' + size / 2 + '" r="' + r + '" fill="none" stroke="url(#' + id + ')" stroke-width="' + stroke + '" ' +
    'stroke-linecap="round" stroke-dasharray="' + c.toFixed(1) + '" stroke-dashoffset="' + off.toFixed(1) + '" style="transition:stroke-dashoffset .45s ease"/></svg>';
}

const pressureStyles = {
  normal: ['正常', '#34d399', 0.23],
  warning: ['升高', '#fbbf24', 0.5],
  critical: ['严重', '#fb7185', 0.86],
};

function drawPressure(canvas, values) {
  const ratio = window.devicePixelRatio || 1;
  const width = canvas.clientWidth || 300, height = canvas.clientHeight || 32;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  const samples = (values || []).slice(-60);
  const step = width / 60;
  samples.forEach((value, i) => {
    const style = pressureStyles[value];
    if (!style) return;
    const x = width - (samples.length - i) * step;
    const y = height * (1 - style[2]);
    ctx.fillStyle = style[1];
    ctx.globalAlpha = 0.22;
    ctx.fillRect(x, y, step + 0.5, height - y);
    ctx.globalAlpha = 1;
    ctx.fillRect(x, y, step + 0.5, 2);
  });
}

function renderMacCard(ref, machine, data) {
  const mac = data?.sys?.platform === 'darwin';
  ref.gpuMemRow.classList.toggle('hidden', mac);
  ref.macBox.classList.toggle('hidden', !mac);
  const models = (data?.modelServices || []).filter((model) => model.active > 0 || model.queued > 0);
  ref.models.classList.toggle('hidden', !models.length);
  renderModelActivity(ref, models);
  if (!mac) return;
  const mem = data.mem;
  const style = pressureStyles[mem.pressure];
  ref.pressure.textContent = style ? style[0] : '暂无数据';
  ref.pressure.style.color = style ? style[1] : '';
  const compressed = mem.compressed == null ? '—' : fmtBytes(mem.compressed);
  const swap = mem.swapOutRate == null ? '—' : fmtRate(mem.swapOutRate);
  ref.memoryDetails.textContent = '压缩 ' + compressed + ' · 近 30 秒换出 ' + swap;
  drawPressure(ref.pressureChart, machine.history.pressure);
}

function renderModelActivity(ref, models) {
  ref.models.innerHTML = models.map((model) => {
    const activity = '活跃 ' + (model.active || 0) + (model.queued == null ? '' : ' / 排队 ' + model.queued);
    const residency = model.memory > 0 ? ' · 驻留 ' + fmtBytes(model.memory) : '';
    const output = model.completedTokensPerSecond > 0 ? ' · 近期完成 ' + model.completedTokensPerSecond.toFixed(1) + ' token/s' : '';
    return '<div class="bar-top"><span title="' + esc(model.name) + '">' + esc(model.name) + '</span><b style="color:var(--ok)">' +
      esc(activity + residency + output) + '</b></div>';
  }).join('');
}

function drawSpark(canvas, cpu, mem) {
  const w = canvas.clientWidth || 300, h = canvas.clientHeight || 42;
  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(w * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  series(ctx, mem, w, h, '#a78bfa', 'rgba(167,139,250,.13)');
  series(ctx, cpu, w, h, '#5b8cff', 'rgba(91,140,255,.20)');
}
function series(ctx, arr, w, h, stroke, fill) {
  if (!arr || arr.length < 2) return;
  const WIN = 60;
  const data = arr.slice(-WIN);
  const step = w / (WIN - 1);
  const x0 = w - (data.length - 1) * step;
  const pts = data.map((v, i) => [x0 + i * step, h - 3 - (clamp(v, 0, 100) / 100) * (h - 10)]);
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) {
    const [px, py] = pts[i - 1], [x, y] = pts[i];
    ctx.quadraticCurveTo(px, py, (px + x) / 2, (py + y) / 2);
  }
  ctx.lineTo(pts[pts.length - 1][0], pts[pts.length - 1][1]);
  ctx.lineTo(pts[pts.length - 1][0], h); ctx.lineTo(pts[0][0], h); ctx.closePath();
  ctx.fillStyle = fill; ctx.fill();
  ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) {
    const [px, py] = pts[i - 1], [x, y] = pts[i];
    ctx.quadraticCurveTo(px, py, (px + x) / 2, (py + y) / 2);
  }
  ctx.lineTo(pts[pts.length - 1][0], pts[pts.length - 1][1]);
  ctx.strokeStyle = stroke; ctx.lineWidth = 1.6; ctx.lineJoin = 'round'; ctx.stroke();
}

/* ------------------------------------------------------------ 状态 */
let STATE = { ts: 0, interval: 1500, machines: [] };
let CFG = { token: '', port: 9111, interval: 1500, machines: [], launchAtLogin: false, agentPath: '' };
let view = 'dashboard';
// 总览卡片是否展开「每核占用」（按钮切换；默认展开，避免界面重启后看起来像数据消失）
let showPerCore = true;
try { const v = localStorage.getItem('fleet.perCore'); showPerCore = v === null ? true : v === '1'; } catch (_) {}
let detail = { id: null, tab: 'overview', procs: null, q: '', sortKey: 'cpu', sortDir: -1, busy: false };
let procTimer = null;

/* ------------------------------------------------------------ 缩放 */
// Ctrl+滚轮 / Ctrl+= / Ctrl+- / Ctrl+0：改 Electron 的 zoomFactor，整个界面等比放大（倍数存进 config.json）
let ZOOM = 1;
const ZOOM_MIN = 0.6, ZOOM_MAX = 2.5;
function clampZoom(z) { return Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Number(z) || 1)) * 100) / 100; }
async function applyZoom(z, quiet) {
  ZOOM = clampZoom(z);
  if (API && API.setZoom) {
    try { ZOOM = clampZoom(await API.setZoom(ZOOM)); } catch (_) {}
  } else {
    // 浏览器演示模式：没有 Electron，用 CSS zoom 近似
    try { document.body.style.zoom = ZOOM; } catch (_) {}
  }
  if (!quiet) toast('缩放 ' + Math.round(ZOOM * 100) + '%');
  return ZOOM;
}
window.addEventListener('wheel', (e) => {
  if (!e.ctrlKey) return;
  e.preventDefault();
  applyZoom(ZOOM + (e.deltaY > 0 ? -0.1 : 0.1));
}, { passive: false });
window.addEventListener('keydown', (e) => {
  if (!e.ctrlKey && !e.metaKey) return;
  if (e.key === '=' || e.key === '+') { e.preventDefault(); applyZoom(ZOOM + 0.1); }
  else if (e.key === '-' || e.key === '_') { e.preventDefault(); applyZoom(ZOOM - 0.1); }
  else if (e.key === '0') { e.preventDefault(); applyZoom(1); }
});

/* ------------------------------------------------------------ 演示数据 */
const DEMO_MACHINES = [
  {
    "id": "m1",
    "name": "Workstation",
    "ip": "192.0.2.10",
    "os": "Windows 11",
    "enabled": true
  },
  {
    "id": "m2",
    "name": "Compute Node",
    "ip": "192.0.2.20",
    "os": "Linux",
    "enabled": true
  },
  {
    "id": "m3",
    "name": "Laptop",
    "ip": "192.0.2.30",
    "os": "macOS",
    "enabled": true
  },
  {
    "id": "m5",
    "name": "Inference Server",
    "ip": "192.0.2.40",
    "os": "Linux",
    "enabled": true
  }
];
const demoSeed = { m1: { cpu: 22, mem: 46 }, m2: { cpu: 8, mem: 33 }, m3: { cpu: 41, mem: 62 }, m4: { cpu: 5, mem: 28 }, m5: { cpu: 63, mem: 71 }, m6: { cpu: 19, mem: 48 }, m7: { cpu: 16, mem: 36 }, m8: { cpu: 12, mem: 29 }, m9: { cpu: 10, mem: 31 } };
/** 演示数据：Linux 共享服务器给 8 卡（带占用进程），个人机给单卡 */
function demoGpus(m, s) {
  const GiB = 1073741824;
  if (/linux/i.test(m.os || '')) {
    const users = ['demo-user', 'demo-worker'];
    return Array.from({ length: 8 }, (_, i) => {
      const total = 48 * GiB;
      const busy = Math.random() < 0.55;
      const used = busy ? total * (0.35 + Math.random() * 0.6) : 0;
      const procs = busy ? [{
        pid: 20000 + i * 37, user: users[(i + 1) % users.length],
        name: i % 3 === 0 ? 'python3' : 'pt_main_thread', mem: Math.round(used * 0.94),
      }] : [];
      return { idx: i, name: 'NVIDIA RTX 5000 Ada', util: busy ? Math.round(15 + Math.random() * 75) : 0, memUsed: used, memTotal: total, temp: busy ? Math.round(52 + Math.random() * 22) : 36, procs };
    });
  }
  const isWin = /windows/i.test(m.os || '');
  return [{
    idx: 0,
    name: isWin ? 'NVIDIA GeForce RTX 4080' : 'Apple M4 Pro (GPU 20-core)',
    util: Math.round(s.cpu * 0.7),
    memUsed: isWin ? 3 * GiB : 0,
    memTotal: isWin ? 16 * GiB : 0,
    temp: 58,
    procs: [],
  }];
}
function demoState() {
  const machines = DEMO_MACHINES.map((m) => {
    const s = demoSeed[m.id];
    s.cpu = clamp(s.cpu + (Math.random() - 0.5) * 14, 1, 97);
    s.mem = clamp(s.mem + (Math.random() - 0.5) * 4, 8, 94);
    const st = STATE.machines.find((x) => x.id === m.id);
    const h = st && st.history ? st.history : { cpu: [], mem: [], pressure: [], netUp: [], netDown: [] };
    const mac = m.os === 'macOS';
    h.pressure.push(mac ? 'normal' : null);
    h.cpu.push(s.cpu); h.mem.push(s.mem);
    h.netUp.push(Math.random() * 3e6); h.netDown.push(Math.random() * 9e6);
    ['cpu', 'mem', 'pressure', 'netUp', 'netDown'].forEach((k) => { if (h[k].length > 90) h[k].shift(); });
    const cores = Array.from({ length: m.id === 'm5' ? 16 : 8 }, () => clamp(s.cpu + (Math.random() - 0.5) * 30, 0, 100));
    const total = m.id === 'm5' ? 128e9 : m.id === 'm3' ? 18e9 : 32e9;
    return {
      id: m.id, name: m.name, ip: m.ip, os: m.os, ts: m.ts, enabled: true, isLocal: m.id === 'm1',
      online: true, latency: 4 + Math.random() * 25, error: null, lastSeen: Date.now(), history: h,
      data: {
        t: Date.now(),
        sys: { hostname: m.name, platform: mac ? 'darwin' : /windows/i.test(m.os) ? 'win32' : 'linux', arch: 'arm64', cpuModel: /windows/i.test(m.os) ? 'Intel Core i9-14900K' : 'Apple M4 Pro', cpuCount: cores.length, osName: m.os, osVersion: m.os.split(' ')[1] || '', deviceModel: m.name, bootTime: Date.now() - (3 + Math.random() * 9) * 86400000 },
        cpu: { cores, total: s.cpu, count: cores.length, loadAvg: [1.2, 1.4, 1.1] },
        mem: { total, used: total * s.mem / 100, available: total * (1 - s.mem / 100), cached: total * 0.12, swapTotal: 8e9, swapUsed: s.mem > 70 ? 1.2e9 : 0, pct: s.mem, pressure: mac ? 'normal' : null, compressed: mac ? 740e6 : null, swapOutRate: mac ? 0 : null },
        disks: /linux/i.test(m.os)
          ? [{ mount: '/', device: '/dev/mapper/vg-root', name: '/dev/mapper/vg-root', type: 'root', size: 100 * 1024 ** 3, used: 62 * 1024 ** 3, free: 38 * 1024 ** 3, pct: 62 },
             { mount: '/home', device: '/dev/sdb1', name: '/dev/sdb1', type: 'partition', size: 7400 * 1024 ** 3, used: 5987 * 1024 ** 3, free: 1413 * 1024 ** 3, pct: 81 },
             { mount: '/data', device: '/dev/sda', name: '/dev/sda', type: 'partition', size: 1833 * 1024 ** 3, used: 798 * 1024 ** 3, free: 1035 * 1024 ** 3, pct: 44 }]
          : [{ mount: 'C:', device: 'C:', name: '系统', type: 'fixed', size: 3726 * 1024 ** 3, used: 1905 * 1024 ** 3, free: 1821 * 1024 ** 3, pct: 51 },
             { mount: 'D:', device: 'D:', name: 'Data', type: 'fixed', size: 1908 * 1024 ** 3, used: 1157 * 1024 ** 3, free: 751 * 1024 ** 3, pct: 61 }],
        net: { up: Math.random() * 3e6, down: Math.random() * 9e6, totalUp: 4.2e10, totalDown: 3.1e11, ifaces: [{ name: /windows/i.test(m.os) ? 'Ethernet' : 'en0', up: 1e6, down: 8e6, totalUp: 4e10, totalDown: 3e11 }, { name: 'tailscale0', up: 2e5, down: 6e5, totalUp: 1e9, totalDown: 4e9 }] },
        gpu: demoGpus(m, s),
        modelServices: m.id === 'm5' ? [{ name: 'Demo LLM', active: 1, queued: 0 }] : [],
        procCount: 240 + Math.floor(Math.random() * 90),
      },
    };
  });
  return { ts: Date.now(), interval: 1500, machines };
}
const demoProcs = ['WindowServer', 'kernel_task', 'Electron', 'Chrome', 'node', 'Code Helper', 'Finder', 'Photos', 'Slack', 'Docker', 'WeChat', 'Safari', 'Xcode', 'python3', 'postgres', 'nginx', 'Spotify', 'Tailscale'];
function demoProcesses() {
  return {
    count: 320,
    list: demoProcs.map((n, i) => {
      const cpu = Math.max(0, (demoProcs.length - i) * (Math.random() * 3 + 0.4) - Math.random() * 2);
      return { pid: 1000 + i * 37, ppid: 1, user: 'demo-user', name: n, cmd: '/Applications/' + n + '.app/Contents/MacOS/' + n, cpu: Math.round(cpu * 10) / 10, rss: (60 + Math.random() * 1400) * 1048576, etime: 3600 * (1 + Math.random() * 40), memPct: Math.random() * 6 };
    }).sort((a, b) => b.cpu - a.cpu),
  };
}

/* ------------------------------------------------------------ 渲染：总览 */
const cardRefs = new Map();

/**
 * 每核网格的密度：核数越多格子越小，始终一屏铺满，不出现滚动条。
 * 卡片内每核区约 400×168，理想的行数 ≈ 列数 × 0.42（这样格子最接近正方形）；
 * 列数优先取 n 的因数里最贴近这个比例的那个，方阵不留残缺行。
 */
const CORE_GRID_H = 168;        // 每核区固定高度，保证各卡片等高
const CORE_ASPECT = 0.42;       // 理想 rows/cols，取自每核区的实际宽高比
function coreGrid(n) {
  if (!n || n < 1) return { cols: 8, rows: 1, showNum: true, gap: 6, h: CORE_GRID_H };
  let best = Math.max(2, Math.round(Math.sqrt(n / CORE_ASPECT)));
  let bestScore = Infinity;
  for (let c = 2; c <= n; c++) {
    if (n % c) continue;
    const score = Math.abs(n / c - c * CORE_ASPECT);
    if (score < bestScore - 1e-9) { bestScore = score; best = c; }
  }
  const cols = Math.max(2, Math.min(best, 26));
  const rows = Math.ceil(n / cols);
  return {
    cols, rows,
    // 行数多到放不下读数、或列太密读数放不进格子时，只留色块（详情走 hover 提示）
    showNum: rows <= 4 && cols <= 12,
    gap: cols >= 13 ? 4 : cols >= 9 ? 5 : 6,
    h: CORE_GRID_H
  };
}

/** 总览卡片里的「每核占用」块：每个 CPU 核心（复用详情页 .core 组件，风格一致） */
function cardCoresHtml(d) {
  const cores = (d.cpu && d.cpu.cores) || [];
  const g = coreGrid(cores.length);
  const peak = cores.length ? Math.max.apply(null, cores) : 0;
  const coreHtml = cores.map((c, i) => {
    const p = clamp(c, 0, 100);
    return '<div class="core" title="核心 ' + i + '：' + Math.round(p) + '%">' +
      '<div class="cb"><i style="height:' + clamp(p, 2, 100) + '%"></i></div>' +
      '<div class="cv num">' + Math.round(p) + '</div></div>';
  }).join('');
  return '<div class="c-cores-head"><span>每核占用</span><b>' + cores.length + ' 核' +
    (cores.length ? '<span class="peak"> · 峰值 ' + Math.round(peak) + '%</span>' : '') + '</b></div>' +
    '<div class="cores mini' + (g.showNum ? '' : ' tight') + '" ' +
      'style="--cols:' + g.cols + ';--gap:' + g.gap + 'px;--grid-h:' + g.h + 'px">' +
      (coreHtml || '<span class="muted small">无每核数据</span>') + '</div>';
}

/**
 * 总览卡片上的 GPU 明细：每块卡的显存占用 + 占用进程。
 * 显存才是判断「这张卡有没有人在用」的主信号——利用率 0% 也可能有人挂着任务。
 */
function cardGpuHtml(m, d) {
  const gpus = d.gpu || [];
  const s = gpuSummary(gpus);
  return '<div class="c-cores-head"><span>GPU 每卡明细</span><b>' + s.count + ' 块 · ' + s.busy + ' 块有占用</b></div>' +
    '<div class="gpu-list">' + gpus.map((g, i) => {
      const p = gpuMemPct(g);
      const u = g.util == null ? null : clamp(Number(g.util), 0, 100);
      const tag = 'GPU' + (g.idx == null ? i : g.idx);
      const name = gpuDisplayName(m.id, g);
      const memTxt = g.memTotal ? fmtBytes(g.memUsed) + ' / ' + fmtBytes(g.memTotal) : d.sys?.platform === 'darwin' ? '统一内存' : '显存不可用';
      const occTxt = gpuOccupantsText(g);
      return '<div class="gpu-row" title="' + esc(tag + ' · ' + name + ' · 显存 ' + memTxt + ' · ' + occTxt) + '">' +
        '<div class="gr-top"><span>' + esc(tag) + '<i class="gu">' + (u == null ? '—' : Math.round(u) + '% 利用') + '</i></span>' +
        '<b>' + memTxt + (p == null ? '' : ' · ' + Math.round(p) + '%') + '</b></div>' +
        '<div class="bar gmem' + (p == null ? '' : memToneClass(p)) + '"><i style="width:' + (p == null ? 0 : p) + '%"></i></div>' +
        '<div class="gocc' + ((g.procs || []).length && gpuBusy(g) ? '' : ' idle') + '">' + esc(occTxt) + '</div></div>';
    }).join('') + '</div>';
}

/** 总览只显示「自己加的服务器」和「真的取到数据的设备」：自动发现的手机/笔记本没数据就不占位 */
function visibleMachines() {
  return STATE.machines.filter((m) => m.enabled !== false && (m.managed !== false || ((m.online || m.stale) && m.data)));
}

function renderCards() {
  const wrap = $('#cards');
  const list = visibleMachines();
  if (wrap.children.length !== list.length) {
    wrap.innerHTML = ''; cardRefs.clear();
    list.forEach((m) => {
      const d = document.createElement('div');
      d.className = 'card'; d.dataset.id = m.id;
      d.innerHTML =
        '<div class="line"></div>' +
        '<div class="c-head"><span class="dot ok"></span><span class="c-name">' + esc(m.name) + '</span>' +
        '<span class="c-badge local hidden">本机</span><span class="c-ip">' + esc(m.ip) + '</span></div>' +
        '<div class="c-sub"><span class="os"></span><span class="sep">·</span><span class="lat"></span></div>' +
        '<div class="c-body"><div class="ring">' + ringSvg(0, 78, 7, '#5b8cff', '#22d3ee') + '<div class="val">0%</div><div class="lbl">CPU</div></div>' +
        '<div class="bars">' +
        '<div class="bar-row"><div class="bar-top"><span>CPU 占用</span><b class="cv">—</b></div><div class="bar cpu"><i style="width:0%"></i></div></div>' +
        '<div class="bar-row"><div class="bar-top"><span>内存</span><b class="mv">—</b></div><div class="bar mem"><i style="width:0%"></i></div></div>' +
        '<div class="bar-row"><div class="bar-top"><span>GPU 利用率</span><b class="gv">—</b></div><div class="bar gpu"><i style="width:0%"></i></div></div>' +
        '<div class="bar-row gpu-mem-row"><div class="bar-top"><span>GPU 显存</span><b class="gmv">—</b></div><div class="bar gmem"><i style="width:0%"></i></div></div>' +
        '</div></div>' +
        '<div class="c-spark"><canvas></canvas></div>' +
        '<div class="c-mac hidden" style="margin-top:10px"><div class="bar-top"><span>统一内存压力</span><b class="pressure-value"></b></div>' +
        '<canvas class="pressure-chart" style="display:block;width:100%;height:32px"></canvas>' +
         '<div class="muted small mac-memory-details"></div></div>' +
        '<div class="model-services hidden" style="margin-top:8px"></div>' +
        '<div class="c-users hidden"></div>' +
        '<div class="c-gpu hidden"></div>' +
        '<div class="c-cores hidden"></div>' +
        '<div class="c-foot"><span class="up">↑ <b>0</b></span><span class="down">↓ <b>0</b></span><span class="pc"></span><span class="sp"></span></div>';
      d.addEventListener('click', () => openDetail(m.id));
      // 每核块内滚动/拖动时不触发「打开详情」
      const coresEl = $('.c-cores', d);
      if (coresEl) coresEl.addEventListener('click', (e) => e.stopPropagation());
      const gpuEl = $('.c-gpu', d);
      if (gpuEl) gpuEl.addEventListener('click', (e) => e.stopPropagation());
      wrap.appendChild(d);
      cardRefs.set(m.id, {
        root: d, dot: $('.dot', d), local: $('.c-badge', d), os: $('.c-sub .os', d), lat: $('.c-sub .lat', d),
        prog: $('.ring circle:last-of-type', d), val: $('.ring .val', d),
        mem: $('.bar.mem i', d), memV: $('.mv', d), cpuBar: $('.bar.cpu i', d), cpuV: $('.cv', d), gpu: $('.bar.gpu i', d), gpuV: $('.gv', d),
        gpuMemRow: $('.gpu-mem-row', d), gpuMemBar: $('.bar.gmem', d), gpuMem: $('.bar.gmem i', d), gpuMemV: $('.gmv', d), gpuBox: $('.c-gpu', d),
        usersBox: $('.c-users', d),
        macBox: $('.c-mac', d), pressure: $('.pressure-value', d), pressureChart: $('.pressure-chart', d),
        memoryDetails: $('.mac-memory-details', d), models: $('.model-services', d),
        canvas: $('canvas', d), up: $('.c-foot .up b', d), down: $('.c-foot .down b', d), pc: $('.c-foot .pc', d), sp: $('.c-foot .sp', d),
        cores: coresEl,
      });
    });
  }
  list.forEach((m) => {
    const r = cardRefs.get(m.id); if (!r) return;
    const d = m.data;
    r.root.classList.toggle('offline', !m.online);
    // 每核占用：按按钮状态展开/收起，并刷新每个核心/GPU 的读数
    if (r.cores) {
      r.cores.classList.toggle('hidden', !showPerCore);
      if (showPerCore) {
        r.cores.innerHTML = (!m.online || !d)
          ? '<div class="c-cores-empty muted small">离线，暂无每核数据</div>'
          : cardCoresHtml(d);
      }
    }
    // GPU 明细常驻，不受「每核占用」开关影响：显存有没有被占，是判断这台机器还有没有人在用卡的主信号
    if (r.gpuBox) {
      const hasGpu = !!(d && d.gpu && d.gpu.length);
      r.gpuBox.classList.toggle('hidden', !hasGpu || !m.online);
      if (hasGpu && m.online) r.gpuBox.innerHTML = cardGpuHtml(m, d);
      if (r.gpuMemRow) r.gpuMemRow.classList.toggle('hidden', !hasGpu);
    }
    // 谁在用：把这台机器上的活跃用户直接写在卡片上
    if (r.usersBox) {
      const uu = m.online ? userUsage(m) : { list: [], logged: new Set() };
      const containerNames = m.online ? containerUsageNames(m) : [];
      r.usersBox.classList.toggle('hidden', !uu.list.length && !containerNames.length);
      if (uu.list.length || containerNames.length) {
        const humans = uu.list.filter((u) => isHumanUser(u.user));
        const shown = humans.length ? humans : uu.list;
        const names = (function () {
          const owners = distinctContainerLabels(m).map((n) => containerOwnerForName(n, m)).filter(Boolean);
          return containerNames.concat(shown.map((u) => u.user).filter((u) =>
            !containerNames.includes(u) && !owners.includes(String(u).toLowerCase())));
        })();
        const shownNames = names.slice(0, 5);
        r.usersBox.innerHTML = '<span class="cu-k">在用</span><span class="cu-v">' + esc(shownNames.join('、')) +
          (names.length > 5 ? ' 等 ' + names.length + ' 人' : '') + '</span>';
      }
    }
    renderMacCard(r, m, m.online ? d : null);
    const tsOff = m.tsOnline === false;
    r.dot.className = 'dot ' + (m.online ? 'ok' : (m.stale || tsOff) ? 'warn' : 'bad');
    r.local.classList.toggle('hidden', !m.isLocal);
    r.os.textContent = m.os || (d && d.sys ? d.sys.osName : '');
    r.lat.textContent = m.online
      ? (m.source === 'push' ? '由探针推送' : (m.source === 'backup' ? '备用连接 · ' : '延迟 ') + Math.round(m.latency) + ' ms')
      : (m.stale ? '重连中 · ' + Math.max(1, Math.floor((Date.now() - m.lastSeen) / 1000)) + ' 秒前采样' : tsOff ? 'Tailscale 离线' : (m.error ? '无法连接' : '离线'));
    r.root.title = m.error ? ('连接错误：' + m.error) : (tsOff ? 'Tailscale 显示这台机器离线' : '');
    // 离线（或还没有数据）时走离线样式，避免停留在上一次的旧数值
    if ((!m.online && !m.stale) || !d) {
      r.val.textContent = '—';
      r.cpuBar.style.width = '0%';
      r.cpuV.textContent = tsOff ? '未开机 / Tailscale 离线' : (m.error ? shortError(m.error) : '—');
      r.pc.textContent = '';
      r.mem.style.width = '0%'; r.memV.textContent = '—';
      r.gpu.style.width = '0%'; r.gpuV.textContent = '—';
      r.gpuMemBar.className = 'bar gmem';
      r.gpuMem.style.width = '0%'; r.gpuMemV.textContent = '—';
      r.up.textContent = '0'; r.down.textContent = '0';
      r.sp.textContent = tsOff && m.tsLastSeen ? '最后在线 ' + String(m.tsLastSeen).replace('T', ' ').slice(5, 16) : '';
      return;
    }
    const cpu = d.cpu.total, mem = d.mem.pct;
    const c = 2 * Math.PI * ((78 - 7) / 2);
    r.prog.setAttribute('stroke-dashoffset', (c * (1 - clamp(cpu, 0, 100) / 100)).toFixed(1));
    r.val.textContent = Math.round(cpu) + '%';
    r.cpuBar.style.width = clamp(cpu, 0, 100) + '%';
    const load = (d.cpu.loadAvg || [])[0];
    r.cpuV.textContent = Math.round(cpu) + '% · ' + d.cpu.count + ' 核' + (load ? ' · 负载 ' + Number(load).toFixed(2) : '');
    r.mem.style.width = clamp(mem, 0, 100) + '%';
    r.memV.textContent = fmtBytes(d.mem.used) + ' / ' + fmtBytes(d.mem.total);
    const g = d.gpu && d.gpu[0];
    const gs = gpuSummary(d.gpu);
    r.gpu.style.width = gs.utilMax == null ? '0%' : clamp(gs.utilMax, 0, 100) + '%';
    // 不要按字符数硬截显卡型号：会把 "RTX 5090" 切成 "RTX 509"。交给 CSS 省略号处理溢出。
    // 型号名优先用 config 里人工指定的 gpuName（驱动报不出区域变体真名，如 5090 D v2）。
    const gnames = (d.gpu || []).map((x) => gpuDisplayName(m.id, x));
    const gname = gnames[0] || '';
    r.gpuV.textContent = !g ? '无'
      : gs.count > 1 ? '最高 ' + Math.round(gs.utilMax == null ? 0 : gs.utilMax) + '% · ' + gs.count + ' 块'
      : (g.util != null ? Math.round(g.util) + '% · ' + gname : gname);
    r.gpuV.title = gs.count > 1 ? gnames.join(' / ') : gname;
    // 显存合计：一天里多数时间是「没人算、但显存被占着」，这个数才是占卡信号
    r.gpuMemBar.className = 'bar gmem' + (gs.pct == null ? '' : memToneClass(gs.pct));
    r.gpuMem.style.width = (gs.pct == null ? 0 : gs.pct) + '%';
    r.gpuMemV.textContent = gs.total
      ? fmtBytes(gs.used) + ' / ' + fmtBytes(gs.total) + ' · ' + gs.busy + '/' + gs.count + ' 卡占用'
      : (g ? '显存不可用' : '—');
    r.up.textContent = fmtRate(d.net.up); r.down.textContent = fmtRate(d.net.down);
    r.pc.textContent = '进程 ' + (d.procCount || '—');
    r.sp.textContent = d.sys && d.sys.bootTime ? '已运行 ' + fmtUptime((Date.now() - d.sys.bootTime) / 1000) : '';
    drawSpark(r.canvas, m.history.cpu, m.history.mem);
  });
}

function renderHint() {
  const off = visibleMachines().filter((m) => !m.online);
  const el = $('#deployHint');
  if (!el) return;
  if (!STATE.machines.length && API && !API.readOnly) {
    el.innerHTML = '<div class="hint-bar"><span>添加第一台设备，开始查看资源。</span><button class="btn sm" id="btnGoDeploy">添加设备</button></div>';
    $('#btnGoDeploy').onclick = () => { view = 'settings'; switchView(); };
    return;
  }
  if (!off.length) { el.innerHTML = ''; return; }
  el.innerHTML = '<div class="hint-bar"><span>还有 <b>' + off.length + '</b> 台机器没连上：' + off.map((m) => esc(m.name)).join('、') +
    ' —— 请检查组网连接、地址与探针状态。</span>' +
    '<button class="btn ghost sm" id="btnDiagAll">诊断</button>' +
    '<button class="btn sm" id="btnGoDeploy">部署指引</button></div>';
  const b = $('#btnGoDeploy');
  if (b) b.onclick = () => { view = 'settings'; switchView(); };
  const dg = $('#btnDiagAll');
  if (dg) dg.onclick = async () => {
    const list = STATE.machines.filter((m) => m.enabled !== false && !m.online);
    dg.textContent = '诊断中…'; dg.disabled = true;
    const out = [];
    for (const m of list) { try { out.push(await API.diagMachine(m)); } catch (_) {} }
    dg.textContent = '诊断'; dg.disabled = false;
    const rows = out.map((r) => '<div style="padding:5px 0;border-bottom:1px solid rgba(255,255,255,.06)">' +
      '<b>' + esc(r.name) + '</b> <span class="muted small">' + esc(r.ip) + '</span>' +
      '<div class="small muted">Tailscale ' + (r.tsOnline === null ? '未知' : r.tsOnline ? '在线' : '离线') +
      ' · ICMP ' + (r.ping ? '通' : '不通') + ' · 端口 ' + (r.health ? '正常' : '无响应') + '</div>' +
      '<div class="small" style="color:#fde68a">' + esc(r.advice) + '</div></div>').join('');
    showInfo('诊断结果（' + out.length + ' 台）', rows + '<div class="small muted" style="margin-top:10px">在「机器与部署」里点单台「诊断」可拿到带令牌的完整部署命令。</div>');
  };
}

function renderSummary() {
  const list = visibleMachines();
  const on = list.filter((m) => m.online && m.data);
  const avg = (f) => (on.length ? on.reduce((s, m) => s + f(m.data), 0) / on.length : 0);
  const cpu = avg((d) => d.cpu.total), mem = avg((d) => d.mem.pct);
  const up = on.reduce((s, m) => s + (m.data.net.up || 0), 0), down = on.reduce((s, m) => s + (m.data.net.down || 0), 0);
  const totalMem = on.reduce((s, m) => s + m.data.mem.total, 0);
  $('#summary').innerHTML =
    stat('在线机器', on.length + '<span class="u">/ ' + list.length + '</span>', '已配置 ' + list.length + ' 台', 'ok') +
    stat('平均 CPU', Math.round(cpu) + '<span class="u">%</span>', '最高 ' + (on.length ? Math.round(Math.max.apply(null, on.map((m) => m.data.cpu.total))) : 0) + '%', cpu >= 70 ? 'warn' : 'ok') +
    stat('平均内存', Math.round(mem) + '<span class="u">%</span>', '合计 ' + fmtBytes(totalMem), mem >= 80 ? 'bad' : 'ok') +
    stat('网络吞吐', '<span style="font-size:19px">↓ ' + fmtRate(down) + '</span>', '↑ ' + fmtRate(up) + ' 总上行', 'ok');
  $('#tbStatus').innerHTML = '<i class="dot ' + (on.length === list.length ? 'ok' : on.length ? 'warn' : 'bad') + '"></i><span>' + on.length + '/' + list.length + ' 在线</span>';
}
function stat(k, v, s, tone) {
  const c = { ok: 'var(--ok)', warn: 'var(--warn)', bad: 'var(--bad)' }[tone] || 'var(--accent)';
  return '<div class="stat"><div class="k"><i class="dot" style="background:' + c + '"></i>' + k + '</div><div class="v num">' + v + '</div><div class="s num">' + esc(s) + '</div></div>';
}

/* ------------------------------------------------------------ 渲染：详情 */
function openDetail(id) {
  detail.id = id; detail.tab = 'overview'; detail.q = ''; detail.procs = null;
  view = 'detail';
  switchView();
  loadProcs();
  if (procTimer) clearInterval(procTimer);
  procTimer = setInterval(() => { if (view === 'detail' && detail.tab === 'processes') loadProcs(); }, 2500);
}
function closeDetail() { view = 'dashboard'; detail.id = null; if (procTimer) { clearInterval(procTimer); procTimer = null; } switchView(); renderCards(); }

function curMachine() { return STATE.machines.find((m) => m.id === detail.id) || null; }

async function loadProcs() {
  if (!detail.id || detail.busy) return;
  const m = curMachine(); if (!m || !m.online) { detail.procs = null; return; }
  detail.busy = true;
  try {
    const r = DEMO ? demoProcesses() : await API.getProcesses(m.id);
    if (detail.id === m.id) { detail.procs = r; if (view === 'detail') renderDetail(); }
  } catch (_) {}
  detail.busy = false;
}

function renderDetail() {
  const m = curMachine(); if (!m) return;
  const d = m.data;
  $('#dName').textContent = m.name;
  $('#dMeta').innerHTML = [
    '<span>' + esc(m.os || (d && d.sys ? d.sys.osName : '')) + '</span>',
    '<span>' + esc(m.ip) + '</span>',
    m.ts ? '<span>Tailscale ' + esc(m.ts) + '</span>' : '',
    m.source === 'push' ? '<span style="color:#93c5fd">由探针推送</span>' : '',
    m.isLocal ? '<span style="color:#6ee7b7">本机</span>' : '',
    '<span><i class="dot ' + (m.online ? 'ok' : m.tsOnline === false ? 'warn' : 'bad') + '"></i> ' +
    (m.online ? '已连接 · ' + Math.round(m.latency) + 'ms' : (m.tsOnline === false ? 'Tailscale 离线' : (m.error || '离线'))) + '</span>',
  ].filter(Boolean).join('');
  $('#dRight').innerHTML = '<button class="btn ghost" id="btnGoProcs">管理进程</button>';
  const gp = $('#btnGoProcs');
  if (gp) gp.onclick = () => {
    detail.tab = 'processes';
    $$('#dTabs .tab').forEach((x) => x.classList.toggle('active', x.dataset.tab === 'processes'));
    renderDetail(); loadProcs();
  };

  const body = $('#dBody');
  if (!d) {
    body.innerHTML = '<div class="panel">' +
      '<div class="panel-head"><h3>无法连接</h3></div>' +
      '<div class="muted small" style="line-height:1.8">' + esc(m.name) + '（' + esc(m.ip) + '）当前连不上。' +
      (m.error ? '<br>错误信息：<code>' + esc(m.error) + '</code>' : '') +
      '<br>最常见的原因：这台机器还没运行探针，或系统防火墙拦住了 ' + (m.port || CFG.port || 9111) + ' 端口。</div>' +
      '<div style="margin-top:12px"><button class="btn ghost sm" id="btnDiagOne">诊断这台机器</button></div></div>';
    const bd = $('#btnDiagOne');
    if (bd) bd.onclick = () => runDiag(m);
    return;
  }

  if (detail.tab === 'overview') { body.innerHTML = renderOverview(d); }
  else if (detail.tab === 'processes') { const h = renderProcesses(); if (h) body.innerHTML = h; }
  else if (detail.tab === 'network') body.innerHTML = renderNetwork(d);
  else body.innerHTML = renderSystem(m, d);
}

/** 系统/服务账号：卡片只显示「人」，其余在详情里仍然可见 */
const SYS_USERS = new Set(['root', 'daemon', 'bin', 'sys', 'sync', 'games', 'man', 'lp', 'mail', 'news', 'uucp', 'proxy',
  'www-data', 'backup', 'list', 'irc', 'gnats', 'nobody', 'message+', 'sshd', 'chrony', 'ntp', 'gdm', 'colord', 'polkitd',
  'dnsmasq', 'etcd', 'redis', 'postgres', 'mysql', 'nginx', 'docker', 'containerd', 'prometheus', 'grafana', 'node_exporter',
  'avahi', 'dbus', 'rtkit', 'pipewire', 'pulse', 'systemd-network', 'systemd-resolve', 'systemd-timesync', '_apt', 'syslog', 'cups', 'cups-browsed', 'geoclue', 'whoopsie', 'kernoops', 'lightdm', 'sddm', 'saned', 'ssl-cert', 'uuidd', 'tss', 'nscd', 'landscape', 'colord', 'rtkit']);
function isHumanUser(u) {
  const s = String(u || '');
  // ps 会把超长账号名截断并加 '+'（systemd+ / message+ / cups-br+），这些都是服务账号
  return !!s && !SYS_USERS.has(s) && !/^_/.test(s) && !/\+$/.test(s);
}

/* ------------------------------------------------------------ 谁在用 */
/**
 * 把「按用户汇总」（探针 /users：进程数、CPU、内存、登录会话）和「GPU 占用进程」
 * 合成一张使用人表：谁在这台机器上跑东西、占了几张卡。
 */
function userUsage(m) {
  const rows = new Map();
  const ent = (name) => {
    if (!rows.has(name)) rows.set(name, { user: name, procs: 0, cpuPct: 0, rss: 0, gpuCards: 0, gpuMem: 0 });
    return rows.get(name);
  };
  ((m && m.users && m.users.users) || []).forEach((u) => {
    if (!u || !u.user) return;
    const cur = ent(u.user);
    cur.procs += Number(u.procs) || 0;
    cur.cpuPct += Number(u.cpuPct) || 0;
    cur.rss += Number(u.rss) || 0;
  });
  const gpus = (m && m.data && m.data.gpu) || [];
  gpus.forEach((g) => {
    const onCard = new Set();
    (g.procs || []).forEach((p) => {
      const who = containerOwnerValue(p) || p.user;
      if (!who || !(Number(p.mem) > 0)) return;
      ent(who).gpuMem += Number(p.mem) || 0;
      onCard.add(who);
    });
    onCard.forEach((u) => { ent(u).gpuCards += 1; });
  });
  const logged = new Set(((m && m.users && m.users.loggedIn) || []).map((x) => String(x).replace(/^.*\\/, '')));
  // 登录了但暂时没跑进程的用户也算「在用」（Windows 探针只报登录会话）
  logged.forEach((u) => { if (!rows.has(u)) ent(u); });
  const list = Array.from(rows.values())
    .filter((u) => u.procs > 0 || u.gpuMem > 0 || logged.has(u.user))
    .sort((a, b) => (isHumanUser(b.user) ? 1 : 0) - (isHumanUser(a.user) ? 1 : 0) ||
      (b.gpuMem - a.gpuMem) || (b.cpuPct - a.cpuPct) || (b.rss - a.rss))
    .slice(0, 10);
  return { list, logged };
}

/** 详情页的「谁在用」表：用户 / 进程数 / CPU / 内存 / GPU 卡数与显存 */
function userPanelHtml(mid) {
  const m = curMachine ? curMachine() : null;
  const target = m && m.id === mid ? m : (STATE.machines || []).find((x) => x.id === mid);
  const uu = userUsage(target);
  const rows = uu.list.map((u) => '<tr><td>' + iconFor(u.user) + ' <b style="margin-left:6px">' + esc(u.user) + '</b>' +
    (uu.logged.has(u.user) ? ' <span class="c-badge">已登录</span>' : '') + '</td>' +
    '<td class="r">' + (u.procs || '—') + '</td>' +
    '<td class="r">' + (Number.isFinite(u.cpuPct) ? u.cpuPct.toFixed(1) + '%' : '—') + '</td>' +
    '<td class="r">' + (u.rss ? fmtBytes(u.rss) : '—') + '</td>' +
    '<td class="r">' + (u.gpuCards ? u.gpuCards + ' 卡 · ' + fmtBytes(u.gpuMem) : '—') + '</td></tr>').join('');
  const containers = containerUsageNames(target);
  const containerHtml = containers.length
    ? '<div class="panel"><div class="panel-head"><h3>容器 / 使用人线索</h3>' +
      '<div class="ph-actions"><span class="muted small">来自 GPU 进程的 Docker 容器名</span></div></div>' +
      '<div class="table-wrap"><table class="table"><thead><tr><th>容器 / 线索</th><th class="r">使用者</th></tr></thead><tbody>' +
      distinctContainerLabels(target).map((name) => '<tr><td>' + esc(name) + '</td><td class="r">' +
        esc(containerOwnerForName(name, target) || '—') + '</td></tr>').join('') + '</tbody></table></div></div>'
    : '';
  const userHtml = uu.list.length ? '<div class="panel"><div class="panel-head"><h3>谁在用</h3>' +
    '<div class="ph-actions"><span class="muted small">按 GPU 显存 → CPU 排序</span></div></div>' +
    '<div class="table-wrap"><table class="table"><thead><tr><th>用户</th><th class="r">进程</th><th class="r">CPU</th>' +
    '<th class="r">内存</th><th class="r">GPU</th></tr></thead><tbody>' + rows + '</tbody></table></div></div>' : '';
  return containerHtml + userHtml;
}

/* ------------------------------------------------------------ 磁盘分区 */
/** 分区列表：过滤伪文件系统与 APFS 只读系统子卷，标题/备注起好人话名字，系统盘排最前 */
function diskList(disks, platform) {
  const PSEUDO = /^(tmpfs|devtmpfs|proc|sysfs|cgroup2?|devpts|efivarfs|squashfs|ramfs|autofs|mqueue|hugetlbfs|tracefs|debugfs|securityfs|pstore|binfmt_misc|configfs|fusectl|nsfs|none|overlay)$/i;
  return (disks || []).filter((d) => {
    if (!(Number(d.size) > 0)) return false;
    const mount = String(d.mount || '');
    const dev = String(d.device || d.name || '');
    if (/^[A-Za-z]:$/.test(mount)) return true;   // Windows 盘符
    if (mount === '/') return true;               // 根卷（容器里可能挂在 overlay 上）
    if (/^\/System\/Volumes\//.test(mount)) return mount === '/System/Volumes/Data';
    if (PSEUDO.test(dev)) return false;           // 老探针没过滤时兜底
    return /^\/dev\//.test(dev);
  }).map((d) => {
    const mount = String(d.mount || '');
    const dev = String(d.device || d.name || '');
    const size = Number(d.size) || 0;
    const used = Number(d.used) || 0;
    const free = Number(d.free) || 0;
    let title = mount || dev;
    let note = dev && dev !== mount ? dev : '';
    if (/^[A-Za-z]:$/.test(mount)) {
      const label = String(d.name || '');
      const kind = d.type === 'network' ? '网络驱动器' : d.type === 'removable' ? '可移动磁盘' : '';
      note = [label && label !== mount ? label : '', kind].filter(Boolean).join(' · ');
    } else if (mount === '/System/Volumes/Data') {
      title = '数据卷';
    } else if (mount === '/') {
      title = platform === 'darwin' ? '系统卷' : '根分区';
    }
    return {
      title, note, size, used, free,
      pct: clamp(size ? (Number(d.pct) || (used / size) * 100) : 0, 0, 100),
      rank: mount === '/' || /^[A-Za-z]:$/.test(mount) ? 0 : 1,
    };
  }).sort((a, b) => a.rank - b.rank || a.title.localeCompare(b.title));
}

/** 详情页的磁盘分区面板：每块盘/每个挂载点的已用、总量、百分比与剩余空间 */
function diskPanelHtml(d) {
  const items = diskList(d.disks, d.sys && d.sys.platform);
  if (!items.length) return '';
  const total = items.reduce((s, x) => s + x.size, 0);
  const rows = items.map((x) => {
    const tone = x.pct >= 90 ? ' bad' : x.pct >= 80 ? ' warn' : '';
    return '<div class="disk-row">' +
      '<div class="dr-top"><span class="dr-name">' + esc(x.title) +
      (x.note ? '<i>' + esc(x.note) + '</i>' : '') + '</span>' +
      '<b>' + fmtBytes(x.used) + ' / ' + fmtBytes(x.size) + ' · ' + Math.round(x.pct) + '%</b></div>' +
      '<div class="bar disk' + tone + '"><i style="width:' + x.pct + '%"></i></div>' +
      '<div class="dr-sub">可用 ' + fmtBytes(x.free) + '</div></div>';
  }).join('');
  return '<div class="panel"><div class="panel-head"><h3>磁盘分区</h3>' +
    '<div class="ph-actions"><span class="muted small">' + items.length + ' 个分区 · 合计 ' + fmtBytes(total) + '</span></div></div>' +
    '<div class="disk-list">' + rows + '</div></div>';
}

/** 详情页顶部的 GPU 仪表：单卡看它自己的利用率，多卡看合计显存占用 */
function gpuGaugeHtml(mid, gpus) {
  if (!gpus || !gpus.length) return '';
  if (gpus.length === 1) {
    const g = gpus[0];
    const u = g.util == null ? null : clamp(Number(g.util), 0, 100);
    const p = gpuMemPct(g);
    return '<div class="gauge"><div class="ring">' + ringSvg(u == null ? 0 : u, 96, 8, '#34d399', '#86efac') +
      '<div class="val">' + (u == null ? '—' : Math.round(u) + '%') + '</div></div>' +
      '<div class="ginfo"><h4>GPU</h4><div class="big" style="font-size:15px">' + esc(gpuDisplayName(mid, g)) + '</div>' +
      '<div class="sub">' + (p == null ? '显存信息不可用' : '显存 ' + fmtBytes(g.memUsed) + ' / ' + fmtBytes(g.memTotal) + '（' + Math.round(p) + '%）') +
      (g.temp ? ' · ' + g.temp + '℃' : '') + '</div></div></div>';
  }
  const s = gpuSummary(gpus);
  return '<div class="gauge"><div class="ring">' + ringSvg(s.pct == null ? 0 : s.pct, 96, 8, '#34d399', '#86efac') +
    '<div class="val">' + (s.pct == null ? '—' : Math.round(s.pct) + '%') + '</div></div>' +
    '<div class="ginfo"><h4>GPU 显存</h4><div class="big num">' + (s.total ? fmtBytes(s.used) + ' / ' + fmtBytes(s.total) : '不可用') + '</div>' +
    '<div class="sub">' + s.count + ' 块卡 · ' + s.busy + ' 块有占用</div>' +
    '<div class="sub">最高利用率 ' + (s.utilMax == null ? '—' : Math.round(s.utilMax) + '%') + '</div></div></div>';
}

/** 详情页的 GPU 明细表：每块卡的显存占用与占用它的进程 */
function gpuPanelHtml(mid, gpus) {
  const rows = gpus.map((g, i) => {
    const p = gpuMemPct(g);
    const u = g.util == null ? null : clamp(Number(g.util), 0, 100);
    const procs = (g.procs || []).filter((x) => Number(x.mem) > 0);
    const occ = procs.length
      ? procs.map((x) => '<div class="gpu-occ-item">' + esc(gpuProcLabel(x)) + ' · ' + esc(x.name) + ' · ' + fmtBytes(x.mem) + ' · PID ' + x.pid + '</div>').join('')
      : '<span class="muted small">' + esc(gpuOccupantsText(g)) + '</span>';
    return '<tr><td>GPU' + (g.idx == null ? i : g.idx) + '<div class="small muted">' + esc(gpuDisplayName(mid, g)) + '</div></td>' +
      '<td class="r">' + (u == null ? '—' : Math.round(u) + '%') + '</td>' +
      '<td class="r">' + (p == null ? '—' : fmtBytes(g.memUsed) + ' / ' + fmtBytes(g.memTotal) + ' · ' + Math.round(p) + '%') + '</td>' +
      '<td class="r">' + (g.temp ? g.temp + '℃' : '—') + '</td>' +
      '<td>' + occ + '</td></tr>';
  }).join('');
  return '<div class="panel"><div class="panel-head"><h3>GPU（' + gpus.length + ' 块）</h3>' +
    '<div class="ph-actions"><span class="muted small">显存才是占卡信号：利用率 0% 也可能有人挂着任务</span></div></div>' +
    '<div class="table-wrap"><table class="table"><thead><tr><th>显卡</th><th class="r">利用率</th><th class="r">显存</th><th class="r">温度</th><th>占用进程</th></tr></thead><tbody>' +
    rows + '</tbody></table></div></div>';
}

function renderOverview(d) {
  const cores = (d.cpu.cores || []).map((c) => '<div class="core"><div class="cb"><i style="height:' + clamp(c, 2, 100) + '%"></i></div><div class="cv num">' + Math.round(c) + '</div></div>').join('');
  const mem = d.mem;
  const usedP = (mem.used / mem.total) * 100, cacheP = (mem.cached / mem.total) * 100;
  const freeP = Math.max(0, 100 - usedP - cacheP);
  const gpus = d.gpu || [];
  const top = (detail.procs && detail.procs.list ? detail.procs.list.slice(0, 6) : []).map((p) =>
    '<tr><td>' + iconFor(p.name) + ' <span style="margin-left:6px">' + esc(p.name) + '</span></td><td class="r">' + p.cpu.toFixed(1) + '%</td><td class="r">' + fmtBytes(p.rss) + '</td></tr>').join('');
  return '' +
    '<div class="panel"><div class="gauges">' +
    '<div class="gauge"><div class="ring">' + ringSvg(d.cpu.total, 96, 8, '#5b8cff', '#22d3ee') + '<div class="val">' + Math.round(d.cpu.total) + '%</div></div>' +
    '<div class="ginfo"><h4>CPU 使用率</h4><div class="big num">' + d.cpu.count + ' 核</div><div class="sub">' + esc(d.sys.cpuModel || '') + '</div>' +
    '<div class="sub">负载 ' + (d.cpu.loadAvg || [0, 0, 0]).map((x) => Number(x).toFixed(2)).join(' / ') + '</div></div></div>' +
    '<div class="gauge"><div class="ring">' + ringSvg(mem.pct, 96, 8, '#a78bfa', '#f0abfc') + '<div class="val">' + Math.round(mem.pct) + '%</div></div>' +
    '<div class="ginfo"><h4>内存</h4><div class="big num">' + fmtBytes(mem.used) + ' / ' + fmtBytes(mem.total) + '</div>' +
    '<div class="sub">可用 ' + fmtBytes(mem.available) + ' · 缓存 ' + fmtBytes(mem.cached) + '</div>' +
    '<div class="sub">交换空间 ' + fmtBytes(mem.swapUsed) + ' / ' + fmtBytes(mem.swapTotal) + '</div></div></div>' +
    gpuGaugeHtml(detail.id, gpus) +
    '</div>' +
    '<div class="panel-head" style="margin-top:16px"><h3>每核占用</h3></div><div class="cores">' + cores + '</div></div>' +
    (gpus.length ? gpuPanelHtml(detail.id, gpus) : '') +
    userPanelHtml(detail.id) +
    diskPanelHtml(d) +
    '<div class="panel-grid">' +
    '<div class="panel"><div class="panel-head"><h3>内存分布</h3></div>' +
    '<div class="mem-split">' +
    '<div style="width:' + usedP + '%;background:linear-gradient(90deg,#a78bfa,#c084fc)">' + (usedP > 12 ? Math.round(usedP) + '%' : '') + '</div>' +
    '<div style="width:' + cacheP + '%;background:linear-gradient(90deg,#5b8cff,#7aa2ff)">' + (cacheP > 12 ? Math.round(cacheP) + '%' : '') + '</div>' +
    '<div style="width:' + freeP + '%;background:rgba(255,255,255,.07);color:var(--muted)">' + (freeP > 12 ? Math.round(freeP) + '%' : '') + '</div>' +
    '</div><div class="legend"><span><i style="background:#a78bfa"></i>已用 ' + fmtBytes(mem.used) + '</span>' +
    '<span><i style="background:#5b8cff"></i>缓存 ' + fmtBytes(mem.cached) + '</span><span><i style="background:rgba(255,255,255,.2)"></i>空闲 ' + fmtBytes(mem.available) + '</span></div></div>' +
    '<div class="panel"><div class="panel-head"><h3>占用最高的进程</h3></div>' +
    (top ? '<table class="table"><tbody>' + top + '</tbody></table>' : '<div class="muted small">加载中…</div>') + '</div>' +
    '</div>';
}

function procRows() {
  const p = detail.procs;
  const q = detail.q.trim().toLowerCase();
  let list = p && p.list ? p.list.slice() : [];
  if (q) list = list.filter((x) => (x.name + ' ' + (x.cmd || '') + ' ' + x.pid).toLowerCase().includes(q));
  const k = detail.sortKey, dir = detail.sortDir;
  list.sort((a, b) => (a[k] > b[k] ? 1 : a[k] < b[k] ? -1 : 0) * dir);
  return list.slice(0, 250).map((x) =>
    '<tr><td><div class="pname">' + iconFor(x.name) + '<div class="txt"><b>' + esc(x.name) + '</b><small>' + esc((x.cmd || '').slice(0, 110)) + '</small></div></div></td>' +
    '<td class="r" style="width:120px"><div class="thin c"><i style="width:' + clamp(x.cpu, 0, 100) + '%"></i></div></td>' +
    '<td class="r" style="width:64px">' + x.cpu.toFixed(1) + '%</td>' +
    '<td class="r" style="width:120px"><div class="thin"><i style="width:' + clamp(x.memPct * 8, 0, 100) + '%"></i></div></td>' +
    '<td class="r" style="width:82px">' + fmtBytes(x.rss) + '</td>' +
    '<td class="r" style="width:70px">' + fmtEtime(x.etime) + '</td>' +
    '<td class="r" style="width:70px">' + (x.user ? esc(x.user) : '—') + '</td>' +
    '<td class="r" style="width:64px">' + x.pid + '</td>' +
    '</tr>').join('');
}
function renderProcesses() {
  const p = detail.procs;
  const th = (key, label, w) => '<th class="sortable r" data-sort="' + key + '" style="width:' + w + '">' + label + (detail.sortKey === key ? (detail.sortDir < 0 ? ' ↓' : ' ↑') : '') + '</th>';
  const body = $('#dBody');
  // 已渲染过则只替换表体，避免打断搜索输入与滚动位置
  if ($('#procSearch', body)) {
    const tb = $('#procTable tbody', body);
    if (tb) tb.innerHTML = procRows() || '<tr><td colspan="8" class="muted">无数据</td></tr>';
    const cnt = $('#procCount', body);
    if (cnt) cnt.textContent = '共 ' + (p ? p.count : 0) + ' 个进程';
    return '';
  }
  return '<div class="panel">' +
    '<div class="searchbar"><input id="procSearch" type="text" placeholder="搜索进程名 / 命令行 / PID" value="' + esc(detail.q) + '" />' +
    '<span class="muted small" id="procCount">共 ' + (p ? p.count : 0) + ' 个进程</span>' +
    '<button class="btn ghost sm" id="procRefresh">刷新</button></div>' +
    '<div class="table-wrap"><table class="table" id="procTable"><thead><tr>' +
    '<th>进程</th><th class="r" style="width:120px">CPU</th><th class="r" style="width:64px">%</th><th class="r" style="width:120px">内存</th>' +
    th('rss', '大小', '82px') + th('etime', '运行时长', '70px') + '<th class="r" style="width:70px">用户</th>' + th('pid', 'PID', '64px') + '<th style="width:56px"></th>' +
    '</tr></thead><tbody>' + (procRows() || '<tr><td colspan="8" class="muted">无数据</td></tr>') + '</tbody></table></div></div>';
}

function renderNetwork(d) {
  const n = d.net || {};
  const rows = (n.ifaces || []).map((i) =>
    '<tr><td>' + esc(i.name) + (/(tailscale|utun|wg)/i.test(i.name) ? ' <span class="c-badge">Tailscale</span>' : '') + '</td>' +
    '<td class="r down">↓ ' + fmtRate(i.down) + '</td><td class="r up">↑ ' + fmtRate(i.up) + '</td>' +
    '<td class="r">' + fmtBytes(i.totalDown) + '</td><td class="r">' + fmtBytes(i.totalUp) + '</td></tr>').join('');
  return '<div class="panel"><div class="panel-head"><h3>网络接口</h3>' +
    '<div class="ph-actions"><span class="muted small">合计 ↓ ' + fmtRate(n.down) + ' · ↑ ' + fmtRate(n.up) + '</span></div></div>' +
    '<div class="table-wrap"><table class="table"><thead><tr><th>接口</th><th class="r">下行速率</th><th class="r">上行速率</th><th class="r">累计接收</th><th class="r">累计发送</th></tr></thead><tbody>' +
    (rows || '<tr><td colspan="5" class="muted">无数据</td></tr>') + '</tbody></table></div></div>';
}

function renderSystem(m, d) {
  const s = d.sys || {};
  const gpuNames = (d.gpu || []).map((g) => gpuDisplayName(detail.id, g));
  const gpuUsed = gpuSummary(d.gpu);
  const kv = [
    ['主机名', s.hostname], ['操作系统', (s.osName || '') + ' ' + (s.osVersion || '')], ['设备型号', s.deviceModel],
    ['CPU', s.cpuModel + ' · ' + s.cpuCount + ' 核'], ['架构', s.arch], ['已运行', fmtUptime((Date.now() - (s.bootTime || Date.now())) / 1000)],
    ['内存总量', fmtBytes(d.mem.total)],
    ['显卡', gpuNames.length ? (gpuNames.length === 1 ? gpuNames[0] : gpuNames.length + ' 块 · ' + Array.from(new Set(gpuNames)).join(' / ')) : '—'],
    ['显存占用', gpuUsed.total ? fmtBytes(gpuUsed.used) + ' / ' + fmtBytes(gpuUsed.total) + ' · ' + gpuUsed.count + ' 块卡' : '—'],
    ['Tailscale IP', m.ip], ['Tailscale 版本', m.ts || '—'], ['探针版本', d.version || '—'], ['响应延迟', Math.round(m.latency) + ' ms'],
  ];
  return '<div class="panel"><div class="panel-head"><h3>系统信息</h3></div><div class="table-wrap"><table class="table"><tbody>' +
    kv.map(([k, v]) => '<tr><td style="width:160px;color:var(--muted)">' + esc(k) + '</td><td>' + esc(v || '—') + '</td></tr>').join('') +
    '</tbody></table></div></div>';
}

/* ------------------------------------------------------------ 设置页 */
function renderSettings() {
  const tb = $('#tblMachines tbody');
  tb.innerHTML = CFG.machines.map((m, i) =>
    '<tr data-i="' + i + '">' +
    '<td><input type="checkbox" ' + (m.enabled !== false ? 'checked' : '') + ' data-f="enabled"></td>' +
    '<td><input type="text" value="' + esc(m.name) + '" data-f="name" style="width:100%;min-width:170px"></td>' +
    '<td><input type="text" value="' + esc(m.ip) + '" data-f="ip" placeholder="组网地址或 DNS" style="width:130px"></td>' +
    '<td><input type="number" value="' + (m.port || CFG.port) + '" data-f="port" style="width:80px"></td>' +
    '<td><input type="text" value="' + esc(m.backupHost || '') + '" data-f="backupHost" placeholder="备用地址（可选）" style="width:130px"> ' +
    '<input type="number" value="' + (m.backupPort || '') + '" data-f="backupPort" placeholder="端口" min="1" max="65535" style="width:72px"></td>' +
    '<td><input type="text" value="' + esc(m.os || '') + '" data-f="os" style="width:150px"></td>' +
    '<td><button class="btn ghost sm" data-diag="' + i + '">诊断</button> <button class="btn ghost sm" data-test="' + i + '">测试</button> <button class="btn ghost sm" data-del="' + i + '">删除</button></td></tr>').join('');
  $('#inpToken').value = CFG.token || '';
  $('#inpPort').value = CFG.port || 9111;
  $('#chkAuto').checked = !!CFG.launchAtLogin;
  $('#chkAutoDiscover').checked = CFG.autoDiscover !== false;
  $('#agentPathHint').innerHTML = '本机探针路径：<code>' + esc(CFG.agentPath || 'src/agent.js') + '</code>（App 启动时会自动在本地拉起）' +
    '<br>界面缩放：<b>' + Math.round(ZOOM * 100) + '%</b> —— Ctrl+滚轮 或 Ctrl+ = / - 调整，Ctrl+0 还原' +
    '<br>手机接口：<code>http://' + esc(((STATE.machines || []).find((m) => m.isLocal) || {}).ip || '本机TailscaleIP') + ':' + (CFG.apiPort || 9112) + '/fleet/state</code>' +
    '（手机端「从控制台取数」填这个地址）';
  renderDeploy();
}
function renderDeploy() {
  const command = 'node fleet-agent.js --port ' + (CFG.port || 9111) + ' --token ' + (CFG.token || 'YOUR_TOKEN');
  $('#deployBox').innerHTML =
    '<div class="deploy-note">导出探针文件并复制到目标机器，在装有 Node.js 的终端运行下面的命令。然后添加目标机器的 Tailscale 或 ZeroTier 地址。</div>' +
    snip('启动探针', command) + snip('注册用户级自启动（可选）', command + ' --install');
}
function snip(title, body) {
  return '<div class="snip"><div class="sh">' + esc(title) + '<button class="copy" data-copy="' + esc(body) + '">复制</button></div><pre>' + esc(body) + '</pre></div>';
}

/* ------------------------------------------------------------ 视图切换 */
function switchView() {
  ['dashboard', 'detail', 'settings'].forEach((v) => $('#view-' + v).classList.toggle('hidden', v !== view));
  $$('.tab[data-view]').forEach((t) => t.classList.toggle('active', (view === 'settings' ? 'settings' : 'dashboard') === t.dataset.view));
  if (view === 'settings') renderSettings();
}

/* ------------------------------------------------------------ 交互 */
function toast(msg, tone) {
  const d = document.createElement('div');
  d.className = 'toast ' + (tone || ''); d.textContent = msg;
  $('#toasts').appendChild(d);
  setTimeout(() => d.remove(), 3200);
}
let modalOk = null;
function confirmBox(title, body, okText, cb) {
  $('#mTitle').textContent = title; $('#mBody').innerHTML = body; $('#mOk').textContent = okText;
  $('#mCancel').hidden = false;
  modalOk = cb; $('#modal').classList.remove('hidden');
}
function showInfo(title, body) {
  $('#mTitle').textContent = title; $('#mBody').innerHTML = body; $('#mOk').textContent = '知道了';
  $('#mCancel').hidden = true; modalOk = null; $('#modal').classList.remove('hidden');
}

async function runDiag(m) {
  if (!m) return;
  if (!API) { showInfo('诊断', '演示模式不支持诊断，请在桌面应用中打开。'); return; }
  toast('正在诊断 ' + m.name + ' …');
  const r = await API.diagMachine(m);
  const line = (ok, label, note) => '<div style="display:flex;gap:9px;padding:4px 0"><i class="dot ' + (ok === null ? 'warn' : ok ? 'ok' : 'bad') + '" style="margin-top:7px"></i>' +
    '<div><b>' + esc(label) + '</b><div class="small muted">' + esc(note || '—') + '</div></div></div>';
  const body =
    '<div style="font-size:13px">' +
    line(r.tsOnline, 'Tailscale 状态', r.tsNote || '—') +
    line(r.ping, '网络连通（ICMP）', r.ping ? '可以 ping 通' : 'ping 不通（也可能只是被 ICMP 策略拦了，仅供参考）') +
    line(r.health, '探针端口 ' + r.port, r.health ? (r.healthNote || '已响应') : (r.healthErr || '无响应')) +
    '</div>' +
    '<div style="margin-top:12px;padding:11px 13px;border-radius:10px;background:rgba(255,255,255,.05);font-size:13px;line-height:1.7">' + esc(r.advice) + '</div>' +
    (r.fix ? '<div style="margin-top:10px"><button class="btn sm" data-copy="' + esc(r.fix) + '">复制修复命令</button></div>' +
      '<pre style="margin-top:8px;padding:10px;border-radius:10px;background:rgba(0,0,0,.25);font-size:11.5px;color:#cbd5e1;white-space:pre-wrap;word-break:break-all;user-select:text;font-family:ui-monospace,Menlo,Consolas,monospace">' + esc(r.fix) + '</pre>' : '');
  showInfo('诊断结果 · ' + m.name, body);
}
$('#mCancel').onclick = () => { $('#modal').classList.add('hidden'); modalOk = null; };
$('#mOk').onclick = () => { const f = modalOk; $('#modal').classList.add('hidden'); modalOk = null; if (f) f(); };

$$('.tab[data-view]').forEach((t) => t.onclick = () => { view = t.dataset.view; switchView(); if (view === 'dashboard') renderCards(); });
$('#btnBack').onclick = closeDetail;
$('#btnRefresh').onclick = async () => { if (API) { const s = await API.pollNow(); STATE = s; renderTick(); } toast('已刷新'); };
// 每核占用开关：展开后每张卡片显示每个 CPU 核心 + 每块 GPU 的实时占用
$('#btnPerCore').onclick = () => {
  showPerCore = !showPerCore;
  $('#btnPerCore').classList.toggle('active', showPerCore);
  try { localStorage.setItem('fleet.perCore', showPerCore ? '1' : '0'); } catch (_) {}
  renderCards();
};
$('#selInterval').onchange = async (e) => { if (API) { await API.saveConfig({ interval: Number(e.target.value) }); CFG.interval = Number(e.target.value); } };
$('#btnMin').onclick = () => API && API.min();
$('#btnMax').onclick = () => API && API.max();
$('#btnClose').onclick = () => API && API.close();

$('#dTabs').onclick = (e) => {
  const t = e.target.closest('.tab'); if (!t) return;
  detail.tab = t.dataset.tab;
  $$('#dTabs .tab').forEach((x) => x.classList.toggle('active', x === t));
  renderDetail();
};

document.addEventListener('click', async (e) => {
  const sort = e.target.closest('th[data-sort]');
  if (sort) {
    const k = sort.dataset.sort;
    if (detail.sortKey === k) detail.sortDir *= -1; else { detail.sortKey = k; detail.sortDir = -1; }
    renderDetail(); return;
  }
  const cp = e.target.closest('button[data-copy]');
  if (cp) { try { await navigator.clipboard.writeText(cp.dataset.copy); toast('已复制到剪贴板', 'ok'); } catch (_) {} return; }
});

$('#dBody').addEventListener('input', (e) => {
  if (e.target.id === 'procSearch') { detail.q = e.target.value; renderDetail(); const i = $('#procSearch'); if (i) { i.focus(); i.setSelectionRange(i.value.length, i.value.length); } }
});
$('#dBody').addEventListener('click', (e) => { if (e.target.id === 'procRefresh') loadProcs(); });

/* 设置页事件 */
$('#btnAddMachine').onclick = () => {
  CFG.machines.push({ id: 'm' + Date.now(), name: '新设备', ip: '', os: '', port: CFG.port, enabled: true });
  saveCfg(); renderSettings();
};
$('#tblMachines').addEventListener('change', (e) => {
  const tr = e.target.closest('tr'); if (!tr) return;
  const i = Number(tr.dataset.i), f = e.target.dataset.f;
  if (!f) return;
  CFG.machines[i][f] = f === 'enabled' ? e.target.checked : (f === 'port' || f === 'backupPort' ? Number(e.target.value) : e.target.value.trim());
  saveCfg();
});
$('#tblMachines').addEventListener('click', async (e) => {
  const t = e.target.closest('button'); if (!t) return;
  if (t.dataset.del !== undefined) { CFG.machines.splice(Number(t.dataset.del), 1); saveCfg(); renderSettings(); return; }
  if (t.dataset.diag !== undefined) { runDiag(CFG.machines[Number(t.dataset.diag)]); return; }
  if (t.dataset.test !== undefined) {
    const m = CFG.machines[Number(t.dataset.test)];
    t.textContent = '测试中';
    const r = API ? await API.testMachine(m) : { ok: true, info: { host: m.name } };
    t.textContent = '测试';
    toast(r.ok ? (m.name + ' 连接正常（' + ((r.info && r.info.host) || '') + '）') : (m.name + '：' + r.error), r.ok ? 'ok' : 'err');
  }
});
$('#btnCopyToken').onclick = async () => { try { await navigator.clipboard.writeText(CFG.token); toast('令牌已复制', 'ok'); } catch (_) {} };
$('#btnNewToken').onclick = () => { CFG.token = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join(''); $('#inpToken').value = CFG.token; saveCfg(); renderDeploy(); toast('已生成新令牌，其它机器需重新部署'); };
$('#inpToken').onchange = () => { const token = $('#inpToken').value.trim(); if (!/^[a-f0-9]{32}$/i.test(token)) { toast('令牌须为 32 位十六进制字符', 'err'); $('#inpToken').value = CFG.token; return; } CFG.token = token; saveCfg(); renderDeploy(); };
$('#inpPort').onchange = () => { CFG.port = Number($('#inpPort').value) || 9111; saveCfg(); renderDeploy(); };
$('#chkAuto').onchange = () => { CFG.launchAtLogin = $('#chkAuto').checked; if (API) API.setAutoLaunch(CFG.launchAtLogin); saveCfg(); };
$('#chkAutoDiscover').onchange = () => { CFG.autoDiscover = $('#chkAutoDiscover').checked; saveCfg(); };
$('#btnExport').onclick = async () => { if (!API) return toast('演示模式'); const r = await API.exportAgent(); toast(r.ok ? '已导出：' + r.path : '导出失败：' + r.error, r.ok ? 'ok' : 'err'); };
$('#btnReveal').onclick = () => API && API.revealAgent();

async function doDiscover() {
  if (!API) { toast('演示模式不支持发现'); return; }
  const r = await API.discover();
  if (!r || !r.ok) { toast('发现失败：' + ((r && r.error) || '未知'), 'err'); return; }
  const known = new Set(CFG.machines.map((m) => m.ip));
  const add = r.peers.filter((p) => !known.has(p.ip) && !known.has((p.dns || '').replace(/\.$/, '')));
  if (!add.length) { toast('没有发现新机器（' + r.peers.length + ' 台已在列表）'); return; }
  confirmBox('发现 ' + add.length + ' 台新机器',
    add.map((p) => '<div style="padding:3px 0">' + esc(p.name || p.ip) + ' · <code>' + esc(p.ip) + '</code> · ' + esc(p.os || '') + (p.isSelf ? ' · <b>本机</b>' : '') + '</div>').join(''),
    '导入', () => {
      add.forEach((p) => CFG.machines.push({ id: 'm' + Date.now() + Math.floor(Math.random() * 999), name: p.name || p.ip, ip: p.isSelf ? p.ip : (p.dns || p.ip).replace(/\.$/, ''), os: p.os || '', ts: p.ts || '', port: CFG.port, enabled: true }));
      saveCfg(); renderSettings(); toast('已导入 ' + add.length + ' 台机器', 'ok');
    });
}
$('#btnDiscover').onclick = doDiscover;
$('#btnDiscover2').onclick = doDiscover;

let saveTimer = null;
function saveCfg() {
  if (!API) { STATE = demoState(); return; }
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    await API.saveConfig({ machines: CFG.machines, token: CFG.token, port: CFG.port, autoDiscover: CFG.autoDiscover !== false, interval: CFG.interval });
    toast('配置已保存');
  }, 350);
}

/* ------------------------------------------------------------ 主循环 */
function renderTick() {
  if (view === 'dashboard') { renderSummary(); renderHint(); renderCards(); }
  else if (view === 'detail') { renderSummary(); renderDetail(); }
}

async function boot() {
  if (API) {
    CFG = await API.getConfig();
    ZOOM = clampZoom(CFG.zoom);
    STATE = await API.getState();
    $('#selInterval').value = String(CFG.interval || 1500);
    API.onState((s) => { STATE = s; renderTick(); });
    API.onConfig((c) => {
      // 正在设置页里编辑时不要打断输入
      const ae = document.activeElement;
      if (view === 'settings' && ae && ae.tagName === 'INPUT' && $('#view-settings').contains(ae)) return;
      CFG = Object.assign(CFG, c);
      if (view === 'settings') renderSettings();
      else if (view === 'dashboard') renderCards();
    });
  } else {
    $('#chipDemo').hidden = false;
    CFG = { token: 'demo-token', port: 9111, interval: 1500, machines: DEMO_MACHINES, agentPath: 'src/agent.js' };
    STATE = { ts: 0, machines: [] };
    setInterval(() => { STATE = demoState(); renderTick(); }, 1500);
    setInterval(() => { if (view === 'detail' && detail.tab === 'processes') { detail.procs = demoProcesses(); renderDetail(); } }, 2500);
  }
  $('#btnPerCore').classList.toggle('active', showPerCore);
  renderTick();
}
boot();

// 调试/自测接口（浏览器演示模式下同样可用）
window.__fleet = {
  get state() { return STATE; },
  get cfg() { return CFG; },
  get view() { return view; },
  set view(v) { view = v; switchView(); if (v === 'dashboard') renderCards(); },
  get detail() { return detail; },
  openDetail, closeDetail, renderTick, renderDetail, runDiag, toast,
  setTab(t) {
    detail.tab = t;
    $$('#dTabs .tab').forEach((x) => x.classList.toggle('active', x.dataset.tab === t));
    renderDetail();
  },
};
