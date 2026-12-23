#!/usr/bin/env node
/**
 * Fleet Monitor Agent - 单文件、零依赖、跨平台（Windows / macOS / Linux）
 * 在被监控机器上运行，通过 HTTP 暴露本机实时资源指标。
 *
 *   node agent.js --port 9111 --token <TOKEN> [--bind 0.0.0.0]
 *   node agent.js --install --port 9111 --token <TOKEN>     # 注册开机自启
 *   node agent.js --uninstall
 *   node agent.js --export <dir>                            # 导出自身到指定目录
 *
 * 接口：
 *   GET  /health      存活检查
 *   GET  /metrics     全量快照（CPU / 内存 / 磁盘 / 网络 / 系统 / GPU）
 *   GET  /processes   进程列表（含瞬时 CPU%）
 *   GET  /tailscale   tailscale status --json
 */
'use strict';

const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { execFile, execFileSync, spawn } = require('child_process');

const VERSION = '1.4.5';
const PLATFORM = process.platform; // darwin | win32 | linux
const IS_WIN = PLATFORM === 'win32';
const IS_MAC = PLATFORM === 'darwin';

// ---------------------------------------------------------------- 参数解析
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const [k, v] = a.slice(2).split('=');
    out[k] = v === undefined ? (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true) : v;
  }
  return out;
}
const ARGS = parseArgs(process.argv.slice(2));

// ---------------------------------------------------------------- 通用工具
function sh(cmd, args, timeout = 4000) {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) resolve({ ok: false, out: '', err: String(err.message || err) });
        else resolve({ ok: true, out: String(stdout || ''), err: String(stderr || '') });
      });
    } catch (e) { resolve({ ok: false, out: '', err: String(e && e.message || e) }); }
  });
}

/** 统一以 UTF-8 输出，避免 Windows 中文环境出现乱码 */
const PS_UTF8 = '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;[Console]::InputEncoding=[System.Text.Encoding]::UTF8;$OutputEncoding=[System.Text.Encoding]::UTF8;';
function ps(script, timeout = 8000) {
  if (!IS_WIN) return Promise.resolve({ ok: false, out: '' });
  return sh('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_UTF8 + script], timeout);
}

function jsonOrNull(text) {
  if (!text) return null;
  try { return JSON.parse(text); } catch (_) { return null; }
}
function asArray(v) { return v == null ? [] : Array.isArray(v) ? v : [v]; }
function num(v, d = 0) { const n = Number(v); return Number.isFinite(n) ? n : d; }
function clamp(n, a, b) { return Math.max(a, Math.min(b, n)); }

/** 解析 ps 的 TIME 列：MM:SS.cc / HH:MM:SS / DD-HH:MM:SS -> 秒 */
function parseCpuTime(s) {
  s = String(s || '').trim();
  if (!s || s === '-') return 0;
  let days = 0;
  if (s.includes('-')) { const p = s.split('-'); days = num(p[0]); s = p[1]; }
  const parts = s.split(':').map((x) => parseFloat(x));
  let sec = 0;
  if (parts.length === 2) sec = parts[0] * 60 + parts[1];
  else if (parts.length === 3) sec = parts[0] * 3600 + parts[1] * 60 + parts[2];
  else sec = parseFloat(s) || 0;
  return days * 86400 + sec;
}

/** 解析 ps 的 ETIME 列 -> 秒 */
function parseEtime(s) {
  s = String(s || '').trim();
  if (!s) return 0;
  let days = 0;
  if (s.includes('-')) { const p = s.split('-'); days = num(p[0]); s = p[1]; }
  const parts = s.split(':').map((x) => parseFloat(x));
  let sec = 0;
  if (parts.length === 3) sec = parts[0] * 3600 + parts[1] * 60 + parts[2];
  else if (parts.length === 2) sec = parts[0] * 60 + parts[1];
  else sec = parseFloat(s) || 0;
  return days * 86400 + sec;
}

// ---------------------------------------------------------------- 缓存容器
function cached(fn, ttlMs) {
  let val = null, at = 0, inflight = null;
  return async function () {
    const now = Date.now();
    if (val !== null && now - at < ttlMs) return val;
    if (inflight) return inflight;
    inflight = (async () => {
      try { val = await fn(); } catch (_) { if (val === null) val = null; }
      at = Date.now(); inflight = null; return val;
    })();
    return inflight;
  };
}

// ---------------------------------------------------------------- 系统信息
const getSysInfo = cached(async () => {
  const info = {
    hostname: os.hostname(),
    platform: PLATFORM,
    arch: os.arch(),
    cpuModel: (os.cpus()[0] && os.cpus()[0].model) || '',
    cpuCount: os.cpus().length,
    bootTime: Date.now() - os.uptime() * 1000,
    osName: PLATFORM,
    osVersion: os.release(),
    deviceModel: '',
  };
  try {
    if (IS_MAC) {
      const sw = await sh('sw_vers', []);
      const m = /ProductName:\s*(.+)/.exec(sw.out) || null;
      const v = /ProductVersion:\s*(.+)/.exec(sw.out) || null;
      const b = /BuildVersion:\s*(.+)/.exec(sw.out) || null;
      if (m) info.osName = m[1].trim();
      if (v) info.osVersion = v[1].trim() + (b ? ' (' + b[1].trim() + ')' : '');
      const brand = await sh('sysctl', ['-n', 'machdep.cpu.brand_string']);
      if (brand.ok) info.cpuModel = brand.out.trim();
      const model = await sh('sysctl', ['-n', 'hw.model']);
      if (model.ok) info.deviceModel = model.out.trim();
    } else if (IS_WIN) {
      const r = await ps(
        '$o=Get-CimInstance Win32_OperatingSystem;' +
        '$c=Get-CimInstance Win32_ComputerSystem;' +
        '[pscustomobject]@{cap=$o.Caption;ver=$o.Version;build=$o.BuildNumber;man=$c.Manufacturer;mod=$c.Model} | ConvertTo-Json -Compress'
      );
      const j = jsonOrNull(r.out.trim());
      if (j) {
        if (j.cap) info.osName = String(j.cap).replace('Microsoft ', '').trim();
        if (j.ver) info.osVersion = j.ver + (j.build ? ' · build ' + j.build : '');
        info.deviceModel = [j.man, j.mod].filter(Boolean).join(' ').trim();
      }
    } else {
      const r = await sh('bash', ['-c', '. /etc/os-release 2>/dev/null; echo "$PRETTY_NAME"']);
      if (r.ok && r.out.trim()) info.osName = r.out.trim();
      const d = await sh('bash', ['-c', 'cat /sys/class/dmi/id/product_name 2>/dev/null || echo ""']);
      if (d.ok) info.deviceModel = d.out.trim();
    }
  } catch (_) {}
  return info;
}, 5 * 60 * 1000);

// ---------------------------------------------------------------- CPU
function cpuRaw() {
  return os.cpus().map((c) => {
    const t = c.times;
    const idle = t.idle;
    const total = t.user + t.nice + t.sys + t.idle + t.irq;
    return { idle, total };
  });
}
let prevCpu = { t: 0, s: cpuRaw() };
// CPU 需要"两个采样点之间的增量"，窗口长度必须稳定。
// 后台 sampler 每秒重置一次基准，若让请求直接调 cpuSnapshot()，窗口会随机落在 0~1s 之间，
// 读数抖动甚至瞬间冲到 100%。这里改为：由 sampler 按固定 1s 窗口算好并缓存，请求只读缓存。
let cpuCache = null, cpuCacheAt = 0;
function freshCpu() {
  if (cpuCache && Date.now() - cpuCacheAt < 2500) return cpuCache;
  const s = cpuSnapshot(400);
  if (s) { cpuCache = s; cpuCacheAt = Date.now(); }
  return cpuCache || { cores: cpuRaw().map(() => 0), total: 0, count: os.cpus().length, loadAvg: [0, 0, 0] };
}
// minWindowMs: 采样窗口下限。窗口过短时 tick 增量极小，比值噪声极大，此时返回 null 让调用方沿用旧值。
function cpuSnapshot(minWindowMs = 0) {
  const now = Date.now();
  const cur = cpuRaw();
  const prev = prevCpu.s;
  const elapsed = now - prevCpu.t;
  prevCpu = { t: now, s: cur };
  if (elapsed < minWindowMs) return null;
  let tT = 0, tI = 0;
  const cores = cur.map((c, i) => {
    const p = prev[i] || c;
    const dTotal = c.total - p.total;
    const dIdle = Math.max(0, c.idle - p.idle);
    // 关键：绝不能给 dTotal 设下限 1。窗口内该核无 tick 增量时，(1-0)/1 会被算成 100% 占用，
    // 空闲核越多、高估越严重（实测整机均值被抬高 4~5 个百分点，瞬时峰值虚高到 72%）。
    if (dTotal <= 0) return 0; // 无有效增量 → 视为空闲，且不参与整机聚合
    tT += dTotal; tI += dIdle;
    return clamp(((dTotal - dIdle) / dTotal) * 100, 0, 100);
  });
  const total = tT > 0 ? clamp(((tT - tI) / tT) * 100, 0, 100) : 0;
  return { cores, total, count: cur.length, loadAvg: (os.loadavg ? os.loadavg() : [0, 0, 0]) };
}

// ---------------------------------------------------------------- Windows 合并采样
// Windows 上每次 PowerShell 调用约 0.5~1s，内存与网络合并为一次调用并缓存
let winCombined = null, winCombinedAt = 0;
// 口径说明（与任务管理器保持一致）：
//   内存已用 = 总物理内存 - AvailableBytes（Available 含 standby/缓存，才是"可立即分配"的口径）
//   页面文件 = SizeStoredInPagingFiles（分配大小），已用 = 分配 - FreeSpaceInPagingFiles
//   注意：不能用 FreeVirtualMemory 推算页面文件——那是"提交余量"，会把已提交内存当成 swap 用量，
//   实测会得出 67GB（真值仅 5.26GB）的错误结果。
const WIN_COMBINED_SCRIPT =
  '$o=Get-CimInstance Win32_OperatingSystem;' +
  '$m=Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory;' +
  '($o|Select-Object FreePhysicalMemory,TotalVisibleMemorySize,SizeStoredInPagingFiles,FreeSpaceInPagingFiles|ConvertTo-Json -Compress);' +
  '($m|Select-Object AvailableBytes,StandbyCacheCoreBytes,StandbyCacheNormalPriorityBytes,StandbyCacheReserveBytes|ConvertTo-Json -Compress);' +
  '(Get-CimInstance Win32_PerfRawData_Tcpip_NetworkInterface|Select-Object Name,BytesReceivedPersec,BytesSentPersec|ConvertTo-Json -Compress)';
// 采样去重：一次 PowerShell 采样要 0.9~9s，而轮询间隔只有 1.5s。
// 若不加锁，每个并发请求都会各起一个 PowerShell，进程堆积后整体超时卡死
// （实测表现：同一 /metrics 一会儿 0.0016s、一会儿 30s 无响应）。
// 锁内再等多轮已够用的旧值也返回，宁可短暂陈旧，也不要堆积。
let winCombinedPromise = null;
async function getWinCombined() {
  if (winCombined && Date.now() - winCombinedAt < 1300) return winCombined;
  if (winCombinedPromise) return winCombinedPromise;
  winCombinedPromise = (async () => {
    try {
      return await sampleWinCombined();
    } finally {
      winCombinedPromise = null;
    }
  })();
  return winCombinedPromise;
}

async function sampleWinCombined() {
  const r = await ps(WIN_COMBINED_SCRIPT, 9000);
  const lines = String(r.out || '').trim().split(/\r?\n/).filter(Boolean);
  const m = jsonOrNull(lines[0] || '') || {};
  const mm = jsonOrNull(lines[1] || '') || {};
  const nets = asArray(jsonOrNull(lines.slice(2).join('\n')));
  const total = num(m.TotalVisibleMemorySize) * 1024 || os.totalmem();
  // 优先用 PerfOS 的 AvailableBytes（任务管理器口径）；取不到时退回 FreePhysicalMemory
  const avail = clamp(num(mm.AvailableBytes) || num(m.FreePhysicalMemory) * 1024 || os.freemem(), 0, total);
  const used = clamp(total - avail, 0, total);
  const swapTotal = num(m.SizeStoredInPagingFiles) * 1024;
  const swapUsed = clamp(swapTotal - num(m.FreeSpaceInPagingFiles) * 1024, 0, swapTotal);
  // Windows 的"备用(standby)"内存即任务管理器里的"缓存"，此前恒为 0 导致内存分布图失真
  const standby = num(mm.StandbyCacheCoreBytes) + num(mm.StandbyCacheNormalPriorityBytes) + num(mm.StandbyCacheReserveBytes);
  const cached = clamp(standby, 0, total - used);
  winCombined = {
    mem: {
      total, used, available: clamp(total - used, 0, total), cached,
      swapTotal, swapUsed, pct: total ? (used / total) * 100 : 0,
    },
    net: nets.map((n) => ({ name: String(n.Name || ''), rx: num(n.BytesReceivedPersec), tx: num(n.BytesSentPersec) })),
  };
  winCombinedAt = Date.now();
  return winCombined;
}

// ---------------------------------------------------------------- 内存
let swapSamples = [];

async function memSnapshot() {
  if (IS_WIN) return (await getWinCombined()).mem;
  const total = os.totalmem();
  let used = total - os.freemem();
  let cachedBytes = 0, swapTotal = 0, swapUsed = 0;
  let macMemory = {};
  try {
    if (IS_MAC) {
      const [vm, sw, pressure] = await Promise.all([
        sh('/usr/bin/vm_stat', []),
        sh('/usr/sbin/sysctl', ['-n', 'vm.swapusage']),
        sh('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level']),
      ]);
      const pageSize = /page size of (\d+)/i.exec(vm.out);
      const psz = pageSize ? num(pageSize[1], 4096) : 4096;
      const grab = (k) => { const m = new RegExp('(?:^|\\n)\\s*' + k + ':\\s*(\\d+)').exec(vm.out); return m ? num(m[1]) * psz : 0; };
      const free = grab('Pages free') + grab('Pages speculative');
      const inactive = grab('Pages inactive') + grab('Pages purgeable');
      cachedBytes = inactive;
      used = total - free - inactive;
      const now = Date.now();
      const swapOut = /(?:^|\n)Swapouts:\s*(\d+)/.exec(vm.out);
      let swapOutRate = null;
      if (pageSize && swapOut) {
        const bytes = Number(swapOut[1]) * psz;
        swapSamples.push({ now, bytes });
        while (swapSamples.length > 1 && swapSamples[1].now <= now - 30000) swapSamples.shift();
        const first = swapSamples[0];
        if (now - first.now >= 5000 && bytes >= first.bytes) swapOutRate = (bytes - first.bytes) * 1000 / (now - first.now);
      }
      macMemory = {
        pressure: { 1: 'normal', 2: 'warning', 4: 'critical' }[pressure.out.trim()] || null,
        compressed: pageSize ? grab('Pages occupied by compressor') : null,
        swapOutRate,
      };
      const m = /total\s*=\s*([\d.]+)([KMG]?)/i.exec(sw.out);
      const u = /used\s*=\s*([\d.]+)([KMG]?)/i.exec(sw.out);
      const unit = (s) => ({ K: 1024, M: 1048576, G: 1073741824 }[(s || '').toUpperCase()] || 1);
      if (m) swapTotal = parseFloat(m[1]) * unit(m[2]);
      if (u) swapUsed = parseFloat(u[1]) * unit(u[2]);
    } else if (PLATFORM === 'linux') {
      const mi = await sh('cat', ['/proc/meminfo']);
      const g = (k) => { const m = new RegExp(k + ':\\s+(\\d+)').exec(mi.out); return m ? num(m[1]) * 1024 : 0; };
      const avail = g('MemAvailable') || os.freemem();
      used = total - avail;
      cachedBytes = g('Cached') + g('Buffers');
      swapTotal = g('SwapTotal'); swapUsed = swapTotal - g('SwapFree');
    }
  } catch (_) {}
  used = clamp(used, 0, total);
  return { total, used, available: total - used, cached: cachedBytes, swapTotal, swapUsed, pct: (used / total) * 100, ...macMemory };
}

// ---------------------------------------------------------------- 磁盘
// 只列真实分区：Windows 的本地/可移动/网络盘，Unix 的 /dev/* 挂载点。
// tmpfs、efivarfs、overlay 这类伪文件系统不是分区，混进来只会把列表塞满。
const DISK_PSEUDO_FS = /^(tmpfs|devtmpfs|proc|sysfs|cgroup2?|devpts|efivarfs|squashfs|ramfs|autofs|mqueue|hugetlbfs|tracefs|debugfs|securityfs|pstore|binfmt_misc|configfs|fusectl|nsfs|none)$/i;
const WIN_DISK_TYPES = { 2: 'removable', 3: 'fixed', 4: 'network' };
const WIN_DISK_LABEL = { removable: '可移动磁盘', fixed: '本地磁盘', network: '网络驱动器' };

const getDisks = cached(async () => {
  const list = [];
  const seen = new Set();
  try {
    if (IS_WIN) {
      // DriveType: 2 可移动、3 本地、4 网络；5(光驱)/0(未知) 不是数据分区。
      const r = await ps('Get-CimInstance Win32_LogicalDisk | Select-Object DeviceID,VolumeName,DriveType,Size,FreeSpace | ConvertTo-Json -Compress');
      asArray(jsonOrNull(r.out.trim())).forEach((d) => {
        const type = WIN_DISK_TYPES[num(d.DriveType)];
        const size = num(d.Size), free = num(d.FreeSpace);
        if (!type || size <= 0) return;
        const used = size - free;
        const id = String(d.DeviceID || '');
        list.push({
          mount: id, device: id, name: String(d.VolumeName || WIN_DISK_LABEL[type]), type,
          size, used, free, pct: (used / size) * 100,
        });
      });
    } else {
      const r = await sh('df', ['-kP']);
      r.out.split('\n').slice(1).forEach((line) => {
        const p = line.trim().split(/\s+/);
        if (p.length < 6) return;
        const device = p[0];
        const size = num(p[1]) * 1024, used = num(p[2]) * 1024, free = num(p[3]) * 1024;
        const mount = p.slice(5).join(' ');
        if (size <= 0) return;
        const isRoot = mount === '/';
        // 容器里 / 可能挂在 overlay 上，那也要显示；其余非 /dev/* 的挂载是伪文件系统
        if (!isRoot && (DISK_PSEUDO_FS.test(device) || !/^\/dev\//.test(device))) return;
        if (IS_MAC) {
          // APFS 把系统卷拆成一堆只读子卷；只留根卷、数据卷和外接的 /Volumes/*
          if (/^\/System\/Volumes\//.test(mount) && mount !== '/System/Volumes/Data') return;
          if (/^\/(private\/var|dev)\b/.test(mount)) return;
        }
        if (seen.has(device)) return;
        seen.add(device);
        list.push({
          mount, device, name: device, type: isRoot ? 'root' : 'partition',
          size, used, free, pct: num(String(p[4]).replace('%', '')),
        });
      });
    }
  } catch (_) {}
  const rank = (d) => (d.mount === '/' || /^[A-Za-z]:$/.test(d.mount) ? 0 : 1);
  list.sort((a, b) => rank(a) - rank(b) || String(a.mount).localeCompare(String(b.mount)));
  return list;
}, 60 * 1000);

// ---------------------------------------------------------------- 网络
async function netRaw() {
  if (IS_WIN) return (await getWinCombined()).net;
  const ifaces = [];
  try {
    if (PLATFORM === 'linux') {
      const r = await sh('cat', ['/proc/net/dev']);
      r.out.split('\n').slice(2).forEach((line) => {
        const m = line.trim().split(/\s+/);
        const name = (m[0] || '').replace(/:$/, '');
        if (!name) return;
        ifaces.push({ name, rx: num(m[1]), tx: num(m[9]) });
      });
    } else if (IS_MAC) {
      const r = await sh('netstat', ['-ibn']);
      r.out.split('\n').forEach((line) => {
        const p = line.trim().split(/\s+/);
        if (p.length < 11 || !/^\d+$/.test(p[4] || '')) return;
        ifaces.push({ name: p[0], rx: num(p[6]), tx: num(p[9]) });
      });
    }
  } catch (_) {}
  return ifaces;
}
let prevNet = null;
function netSnapshot(raw) {
  const now = Date.now();
  const map = new Map(raw.map((i) => [i.name, i]));
  if (!prevNet) { prevNet = { t: now, map }; return { up: 0, down: 0, totalUp: 0, totalDown: 0, ifaces: [] }; }
  const dt = Math.max(0.2, (now - prevNet.t) / 1000);
  const out = [];
  let up = 0, down = 0, totalUp = 0, totalDown = 0;
  map.forEach((cur, name) => {
    const p = prevNet.map.get(name);
    totalUp += cur.tx; totalDown += cur.rx;
    if (!p) { out.push({ name, up: 0, down: 0, totalUp: cur.tx, totalDown: cur.rx }); return; }
    const u = Math.max(0, (cur.tx - p.tx) / dt), d = Math.max(0, (cur.rx - p.rx) / dt);
    up += u; down += d;
    out.push({ name, up: u, down: d, totalUp: cur.tx, totalDown: cur.rx });
  });
  prevNet = { t: now, map };
  out.sort((a, b) => (b.up + b.down) - (a.up + a.down));
  return { up, down, totalUp, totalDown, ifaces: out.slice(0, 12) };
}

// ---------------------------------------------------------------- GPU
// 远程控制软件（向日葵/ToDesk/GameViewer…）会往系统里插虚拟显示适配器，
// 它们出现在 Win32_VideoController 里但挂在 ROOT\DISPLAY 下，不是真显卡。
const VIRTUAL_GPU_RE = /(virtual|idd|gameviewer|oray|todesk|rustdesk|parsec|mirror|basic render|microsoft basic)/i;
let lastNvidiaGpus = null;
let lastNvidiaAt = 0;
let macGpuName = null; // macOS：Apple 芯片型号不变，成功解析一次后永久复用

const GPU_QUERY = 'index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,uuid';
// 显存占用远比分时利用率更能说明「这张卡有没有人在用」：0% 利用也可能是挂着任务。
const GPU_APPS_QUERY = 'pid,process_name,used_memory,gpu_uuid';

// nvidia-smi 的占用进程只给 pid，用户名要另查。按 pid 缓存 5 分钟：
// 每次 GPU 采样（4s）都起一次 PowerShell 约 1s，会把本机拖慢，且同一进程的用户名不会变。
const gpuUserCache = new Map();
const GPU_USER_TTL = 5 * 60 * 1000;
const GPU_USER_NEG_TTL = 15 * 1000;

/**
 * 查询 pid 对应的用户名。
 * 查不到（跨用户、容器内 pid、进程已退出）时该 pid 不出现在返回值里。
 * @param {number[]} pids 待查进程号
 * @returns {Promise<Map<number, string>>} pid -> 用户名
 */
async function resolveGpuUsers(pids) {
  const now = Date.now();
  const out = new Map();
  const want = [];
  pids.forEach((pid) => {
    const hit = gpuUserCache.get(pid);
    if (hit) {
      const ttl = hit.user ? GPU_USER_TTL : GPU_USER_NEG_TTL;
      if (now - hit.at < ttl) {
        if (hit.user) out.set(pid, hit.user);
        return;
      }
    }
    if (want.indexOf(pid) < 0) want.push(pid);
  });
  if (!want.length) return out;
  const seen = new Set();
  try {
    if (IS_WIN) {
      const filter = want.map((p) => 'ProcessId=' + p).join(' or ');
      const r = await ps(
        'Get-CimInstance Win32_Process -Filter "' + filter + '" | ForEach-Object{' +
        '$o=$_|Invoke-CimMethod -MethodName GetOwner;' +
        '[pscustomobject]@{pid=$_.ProcessId;domain=$o.Domain;user=$o.User}}|ConvertTo-Json -Compress',
        6000
      );
      asArray(jsonOrNull(r.out.trim())).forEach((o) => {
        const pid = num(o.pid);
        const user = String(o.user || '');
        const domain = String(o.domain || '');
        const full = user ? (domain ? domain + '\\' + user : user) : '';
        seen.add(pid);
        gpuUserCache.set(pid, { user: full, at: Date.now() });
        if (full) out.set(pid, full);
      });
    } else {
      const r = await sh('ps', ['-o', 'pid=,user=', '-p', want.join(',')], 4000);
      r.out.split('\n').forEach((line) => {
        const m = /^\s*(\d+)\s+(\S+)/.exec(line);
        if (!m) return;
        seen.add(num(m[1]));
        gpuUserCache.set(num(m[1]), { user: m[2], at: Date.now() });
        out.set(num(m[1]), m[2]);
      });
    }
  } catch (_) {}
  // 查不到的 pid（进程已退出、跨用户被拒、容器内 pid）同样缓存空值，
  // 否则每轮 GPU 采样都会重新查一次，长期占用一张卡的死 pid 会一直触发查询。
  want.forEach((pid) => { if (!seen.has(pid)) gpuUserCache.set(pid, { user: '', at: Date.now() }); });
  return out;
}

// Linux 上跑在 Docker 里的 GPU 进程通常属于 root；用 cgroup 找到容器 ID，
// 再从 docker ps / inspect 取容器名和挂载目录，界面就能判断真实使用者。按 pid 缓存，避免每轮 GPU 采样都调 docker。
const gpuContainerCache = new Map();
const GPU_CONTAINER_TTL = 5 * 60 * 1000;
let dockerNameCache = { at: 0, map: null };
let linuxUserCache = { at: 0, set: null };
const CONTAINER_OWNER_STOP = new Set(['root', 'daemon', 'bin', 'sys', 'nobody', 'gdm', 'polkitd',
  'slurm', 'etcd', 'docker', 'workspace', 'workspaces', 'home', 'homes', 'fastdata', 'data',
  'models', 'model', 'repo', 'code', 'codex', 'results', 'result', 'tmp', 'temp', 'mnt', 'media',
  'public', 'shared', 'cache', 'logs', 'log', 'runs', 'run', 'jobs', 'job']);

async function linuxUsernames() {
  if (linuxUserCache.set && Date.now() - linuxUserCache.at < GPU_CONTAINER_TTL) return linuxUserCache.set;
  const out = new Set();
  try {
    const text = await fs.promises.readFile('/etc/passwd', 'utf8');
    text.split('\n').forEach((line) => {
      const p = line.split(':');
      const name = String(p[0] || '').toLowerCase();
      const uid = num(p[2], 0);
      if (uid >= 1000 && uid < 65534 && /^[a-z][a-z0-9_-]*$/.test(name)) out.add(name);
    });
  } catch (_) {}
  linuxUserCache = { at: Date.now(), set: out };
  return out;
}
function cleanOwner(v, known) {
  const s = String(v || '').toLowerCase().replace(/^.*\\/, '').replace(/^.*\//, '').trim();
  if (!s || s.length > 12 || !/^[a-z][a-z0-9]*$/.test(s) || CONTAINER_OWNER_STOP.has(s) || !known.has(s)) return '';
  return s;
}
function ownerFromPath(value, known) {
  const m = /(?:^|\/)(?:home|fastdata|data|workspace|workspaces|users|mnt)\/([a-z][a-z0-9_-]{1,20})(?:\/|$)/i.exec(String(value || ''));
  return m ? cleanOwner(m[1], known) : '';
}
function ownerFromSources(name, labels, env, mounts, known) {
  // 先信显式标签/环境变量和挂载目录；随机容器名放最后，避免把 Docker 随机词误判成人。
  if (labels && typeof labels === 'object') {
    for (const k of Object.keys(labels)) {
      if (!/^(fleet\.(owner|user)|owner|user)$/i.test(k)) continue;
      const v = labels[k];
      const o = cleanOwner(v, known) || ownerFromPath(v, known);
      if (o) return o;
    }
  }
  if (Array.isArray(env)) {
    for (const item of env) {
      const s = String(item || '');
      const i = s.indexOf('=');
      if (i <= 0) continue;
      const k = s.slice(0, i), v = s.slice(i + 1);
      if (!/^(FLEET_OWNER|FLEET_USER|JOB_OWNER|SLURM_JOB_USER|OWNER|USER|LOGNAME|HOME|PWD|WORKSPACE|WORKDIR|SLURM_SUBMIT_DIR)$/i.test(k)) continue;
      const o = cleanOwner(v, known) || ownerFromPath(v, known);
      if (o) return o;
    }
  }
  const list = Array.isArray(mounts) ? mounts : String(mounts || '').split(';');
  for (const src of list) { const o = ownerFromPath(src, known); if (o) return o; }
  const parts = String(name || '').toLowerCase().replace(/^\//, '').split(/[-_.]/).filter(Boolean);
  for (const p of parts) {
    if (known.has(p) && !CONTAINER_OWNER_STOP.has(p)) return p;
  }
  return '';
}

async function dockerNames(activeIds) {
  const now = Date.now();
  if (!dockerNameCache.map || now - dockerNameCache.at >= GPU_CONTAINER_TTL) dockerNameCache = { at: now, map: new Map() };
  const map = dockerNameCache.map;
  const wanted = Array.from(new Set(activeIds || [])).filter((id) => !map.has(id));
  if (!wanted.length) return map;
  const known = await linuxUsernames();
  const fmt = '{{.Id}}|||{{.Name}}|||{{json .Config.Labels}}|||{{json .Config.Env}}|||{{range .Mounts}}{{.Source}};{{end}}';
  await Promise.all(wanted.map(async (id) => {
    const rr = await sh('docker', ['inspect', '--format', fmt, id], 10000);
    if (!rr.ok || !rr.out.trim()) return;
    const raw = rr.out.trim().split('\n')[0];
    const p = raw.split('|||');
    if (p.length < 5) return;
    const name = String(p[1] || '').trim().replace(/^\//, '');
    let labels = null, env = null;
    try { labels = JSON.parse(p[2] || 'null'); } catch (_) {}
    try { env = JSON.parse(p[3] || 'null'); } catch (_) {}
    map.set(id, {
      id: String(p[0] || id).trim(),
      name,
      owner: ownerFromSources(name, labels, env, p.slice(4).join('|||'), known),
    });
  }));
  dockerNameCache.at = now;
  return map;
}

async function resolveGpuContainers(pids) {
  if (IS_WIN || IS_MAC || !pids.length) return new Map();
  const now = Date.now();
  const out = new Map();
  const want = [];
  pids.forEach((pid) => {
    const hit = gpuContainerCache.get(pid);
    if (hit && now - hit.at < GPU_CONTAINER_TTL) {
      if (hit.container) out.set(pid, hit.container);
    } else if (want.indexOf(pid) < 0) want.push(pid);
  });
  if (!want.length) return out;
  const ids = new Map();
  await Promise.all(want.map(async (pid) => {
    try {
      const text = await fs.promises.readFile('/proc/' + pid + '/cgroup', 'utf8');
      const m = /(?:docker|cri-containerd|containerd)-([0-9a-f]{12,64})(?:\.scope|\.slice)?/.exec(text);
      if (m) ids.set(pid, m[1]);
    } catch (_) {}
  }));
  if (ids.size) {
    const names = await dockerNames(Array.from(new Set(ids.values())));
    Array.from(ids.keys()).forEach((pid) => {
      const id = ids.get(pid);
      let hit = null;
      names.forEach((value, key) => { if (!hit && (key === id || key.startsWith(id) || id.startsWith(key))) hit = value; });
      const container = {
        id,
        name: hit && hit.name ? hit.name : '',
        owner: hit && hit.owner ? hit.owner : '',
      };
      gpuContainerCache.set(pid, { container, at: now });
      out.set(pid, container);
    });
  }
  want.forEach((pid) => { if (!ids.has(pid)) gpuContainerCache.set(pid, { container: null, at: now }); });
  return out;
}

/**
 * 用 nvidia-smi 采样每块卡的利用率/显存/温度，并挂上占用该卡的进程。
 * 两条查询并发执行：--query-gpu 与 --query-compute-apps 不能合并成一次调用。
 * @returns {Promise<object[]|null>} GPU 列表；nvidia-smi 不可用时返回 null（交给 WMI / system_profiler 兜底）
 */
async function sampleNvidia() {
  const [gpuRes, appRes] = await Promise.all([
    sh('nvidia-smi', ['--query-gpu=' + GPU_QUERY, '--format=csv,noheader,nounits'], 5000),
    sh('nvidia-smi', ['--query-compute-apps=' + GPU_APPS_QUERY, '--format=csv,noheader,nounits'], 5000),
  ]);
  if (!gpuRes.ok || !gpuRes.out.trim()) return null;
  const byUuid = new Map();
  const gpus = gpuRes.out.trim().split('\n').filter((line) => line.trim()).map((line, i) => {
    const p = line.split(',').map((s) => s.trim());
    const g = {
      idx: /^\d+$/.test(p[0]) ? num(p[0]) : i,
      name: p[1],
      util: num(p[2]),
      memUsed: num(p[3]) * 1048576,
      memTotal: num(p[4]) * 1048576,
      temp: num(p[5]),
      procs: [],
    };
    if (p[6]) byUuid.set(p[6], g);
    return g;
  });
  if (appRes.ok && appRes.out.trim()) {
    // process_name 可能是含逗号的完整路径，故显存与 uuid 从行尾往前取，中间整段都算名字
    const apps = [];
    appRes.out.trim().split('\n').forEach((line) => {
      if (!line.trim()) return;
      const parts = line.split(',');
      if (parts.length < 4) return;
      const pid = parts[0].trim();
      const memMb = parts[parts.length - 2].trim();
      const uuid = parts[parts.length - 1].trim();
      const raw = parts.slice(1, -2).join(',').trim();
      // WDDM 驱动对图形上下文只报 [N/A]，拿不到显存用量，这类进程不代表有人在占卡
      if (!/^\d+$/.test(pid) || !/^\d+$/.test(memMb) || !(num(memMb) > 0)) return;
      apps.push({ pid: num(pid), uuid, mem: num(memMb) * 1048576, name: path.basename(raw.replace(/\\/g, '/')) || raw });
    });
    const mapped = apps.filter((a) => byUuid.has(a.uuid));
    if (mapped.length) {
      const pids = Array.from(new Set(mapped.map((a) => a.pid)));
      const [users, containers] = await Promise.all([resolveGpuUsers(pids), resolveGpuContainers(pids)]);
      mapped.forEach((a) => {
        const g = byUuid.get(a.uuid);
        if (!g) return;
        // 同一进程在同一张卡上可能有多个 context，合并成一条
        const same = g.procs.find((x) => x.pid === a.pid);
        if (same) { same.mem += a.mem; return; }
        const container = containers.get(a.pid) || null;
        g.procs.push({
          pid: a.pid, name: a.name, mem: a.mem, user: users.get(a.pid) || '',
          container: container && container.name ? container.name : '',
          containerId: container && container.id ? container.id : '',
          containerOwner: container && container.owner ? container.owner : '',
        });
      });
      gpus.forEach((g) => g.procs.sort((x, y) => y.mem - x.mem));
    }
  }
  return gpus;
}

const getGpu = cached(async () => {
  try {
    const fresh = await sampleNvidia();
    if (fresh) {
      lastNvidiaGpus = fresh;
      lastNvidiaAt = Date.now();
      return fresh;
    }
  } catch (_) {}
  // nvidia-smi 偶发超时（机器忙/驱动忙）时别急着退回 WMI——否则会把虚拟显卡显示成主显卡，
  // 界面上就会出现「显卡型号突然变了」。2 分钟内沿用上次成功读数。
  if (lastNvidiaGpus && Date.now() - lastNvidiaAt < 120000) return lastNvidiaGpus;
  const gpus = [];
  try {
    if (IS_WIN) {
      const r = await ps('Get-CimInstance Win32_VideoController | Select-Object Name,AdapterRAM,PNPDeviceID | ConvertTo-Json -Compress');
      asArray(jsonOrNull(r.out.trim()))
        .filter((g) => {
          const name = String(g.Name || '');
          const id = String(g.PNPDeviceID || '');
          if (VIRTUAL_GPU_RE.test(name)) return false;
          // 真实显卡挂在 PCI 总线上；虚拟适配器是 ROOT\DISPLAY\0000 这类
          if (id && !/^PCI\\/i.test(id)) return false;
          return true;
        })
        .forEach((g) => gpus.push({ idx: gpus.length, name: g.Name, util: null, memTotal: num(g.AdapterRAM) || 0, memUsed: 0, temp: null, procs: [] }));
    } else if (IS_MAC) {
      // system_profiler 偶发 >8s 超时，一旦失败 GPU 就变「无」并卡到下次轮询。
      // Apple 芯片型号运行期不变 → 成功解析一次后永久复用，且之后不再调用 system_profiler
      // （该命令本身要 5~9s，是 macOS 上 /metrics 慢到被控制台判超时的主因）。
      // 顺带兼容中文系统输出（芯片型号：）。
      if (!macGpuName) {
        const r = await sh('system_profiler', ['SPDisplaysDataType'], 12000);
        const m = /Chipset Model:\s*(.+)/.exec(r.out) || /芯片型号[：:]\s*(.+)/.exec(r.out);
        if (m) macGpuName = m[1].trim();
      }
      if (macGpuName) gpus.push({ idx: 0, name: macGpuName, util: null, memTotal: 0, memUsed: 0, temp: null, procs: [] });
    }
  } catch (_) {}
  return gpus;
  // GPU 利用率是瞬时值，缓存过久会让读数严重滞后（曾设 30s，实测比真值低 60%+）。
  // nvidia-smi 单次调用约 0.3~0.8s，取 4s 兼顾实时性与开销。
}, 4000);

// ---------------------------------------------------------------- 进程
async function procRawUnix() {
  const r = await sh('ps', ['-Ao', 'pid=,ppid=,user=,time=,rss=,etime=,command='], 6000);
  const list = [];
  r.out.split('\n').forEach((line) => {
    if (!line.trim()) return;
    const p = line.trim().split(/\s+/, 7);
    if (p.length < 6) return;
    const cmd = p[6] || '';
    list.push({
      pid: num(p[0]), ppid: num(p[1]), user: p[2],
      cpuTime: parseCpuTime(p[3]), rss: num(p[4]) * 1024,
      etime: parseEtime(p[5]), cmd,
      name: path.basename(cmd.split(/\s+/)[0] || '') || '?',
    });
  });
  return list;
}

// 可执行路径变化很少，只在首次采样时取一次，之后复用缓存。
// 原实现每次都跑一遍 Get-CimInstance Win32_Process（~3s），加上性能计数器查询共 ~8s，
// 在机器繁忙时会撞上 9s 超时 → 采样失败 → 进程列表一直为空。
let procPathCache = null;
async function procRawWin() {
  const wantPaths = !procPathCache;
  const script =
    (wantPaths ? '$p=@{};Get-Process|ForEach-Object{if($_.Path){$p[[int]$_.Id]=$_.Path}};' : '') +
    'Get-CimInstance Win32_PerfFormattedData_PerfProc_Process|ForEach-Object{' +
    '[pscustomobject]@{pid=$_.IDProcess;name=$_.Name;cpu=$_.PercentProcessorTime;ws=$_.WorkingSetPrivate;et=$_.ElapsedTime;th=$_.ThreadCount;pp=$_.CreatingProcessID' +
    (wantPaths ? ';path=$p[[int]$_.IDProcess]' : '') +
    '}}|ConvertTo-Json -Compress';
  const r = await ps(script, 15000);
  const arr = asArray(jsonOrNull(r.out.trim()));
  if (wantPaths && arr.length) {
    procPathCache = new Map();
    arr.forEach((o) => { if (o.path) procPathCache.set(num(o.pid), String(o.path)); });
  }
  const ncpu = os.cpus().length;
  return arr.map((o) => ({
    pid: num(o.pid), ppid: num(o.pp), user: '',
    cpuTime: num(o.cpu) / 100 * ncpu, // 换算成"核·秒"尺度，便于统一 delta 计算
    cpuPct: num(o.cpu),
    rss: num(o.ws), etime: num(o.et), threads: num(o.th),
    cmd: (o.path || (procPathCache && procPathCache.get(num(o.pid))) || o.name || ''),
    name: String(o.name || '?').replace(/#\d+$/, ''),
  })).filter((p) => p.pid > 0 && p.name !== '_Total' && p.name !== 'Idle');
}

const getProcRaw = () => (IS_WIN ? procRawWin() : procRawUnix());

let procSamples = [];
let procTimer = null;
async function tickProcesses() {
  try {
    const list = await getProcRaw();
    const map = new Map();
    list.forEach((p) => map.set(p.pid, p));
    procSamples.push({ t: Date.now(), map, list });
    if (procSamples.length > 4) procSamples.shift();
  } catch (_) {}
}

function processesSnapshot(limit = 200) {
  // Windows 的 PercentProcessorTime 是瞬时值，单次采样即可；
  // Unix 需要两个采样点的 cpuTime 差分，故要求 2 份。
  const need = IS_WIN ? 1 : 2;
  if (procSamples.length < need) return { list: [], count: 0, threads: 0 };
  const a = procSamples[procSamples.length - 1];
  const b = procSamples.length >= 2 ? procSamples[procSamples.length - 2] : a;
  const dt = Math.max(0.3, (a.t - b.t) / 1000);
  const ncpu = os.cpus().length;
  const out = [];
  let threads = 0;
  a.map.forEach((cur, pid) => {
    const prev = b.map.get(pid);
    // 统一口径：占整机 CPU 的百分比（0~100）
    let cpu = 0;
    if (IS_WIN) cpu = (cur.cpuPct || 0) / ncpu;
    else if (prev) cpu = clamp((Math.max(0, cur.cpuTime - prev.cpuTime) / dt) * 100 / ncpu, 0, 100);
    threads += cur.threads || 0;
    out.push({
      pid, ppid: cur.ppid, user: cur.user, name: cur.name,
      cpu: Math.round(cpu * 10) / 10, rss: cur.rss, etime: cur.etime,
      memPct: (cur.rss / os.totalmem()) * 100,
    });
  });
  out.sort((x, y) => y.cpu - x.cpu || y.rss - x.rss);
  return { list: out.slice(0, limit), count: out.length, threads };
}

// ---------------------------------------------------------------- Tailscale
function tailscaleBin() {
  if (IS_WIN) return 'C:\\Program Files\\Tailscale\\tailscale.exe';
  if (IS_MAC) return '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
  return 'tailscale';
}
async function tailscaleStatus() {
  let bin = tailscaleBin();
  try { if (!IS_WIN && !IS_MAC) await sh('bash', ['-c', 'command -v tailscale']); } catch (_) {}
  let r = await sh(bin, ['status', '--json'], 6000);
  if (!r.ok) r = await sh('tailscale', ['status', '--json'], 6000);
  const j = jsonOrNull(r.out.trim());
  return j || { error: r.ok ? 'parse failed' : 'unavailable' };
}

// ---------------------------------------------------------------- 采样循环
let lastRequestAt = 0;
let metricsTimer = null;
let procSampleWanted = 0;
let cachedMem = null, cachedMemAt = 0;
let cachedNet = null, cachedNetAt = 0;

// Windows 上一次 PowerShell 采样要 ~850ms，必须防重入：
// 否则 setInterval 会叠加多次采集，既拖慢机器，又让前后两个采样点的时间窗错乱。
let samplingMemNet = null;
async function sampleMemNet() {
  // 并发请求共用同一次采样（原来直接 return 会让调用方拿到 null 内存数据）
  if (samplingMemNet) return samplingMemNet;
  samplingMemNet = (async () => {
    try {
      // 先记起点，netSnapshot 用两次"真实采样时刻"的差算速率，避免把 PowerShell 耗时算进窗口
      try { cachedMem = await memSnapshot(); cachedMemAt = Date.now(); } catch (_) {}
      try { cachedNet = netSnapshot(await netRaw()); cachedNetAt = Date.now(); } catch (_) {}
    } finally { samplingMemNet = null; }
  })();
  return samplingMemNet;
}

function ensureSampler() {
  lastRequestAt = Date.now();
  if (metricsTimer) return;
  const step = async () => {
    if (Date.now() - lastRequestAt > 60000) {
      clearInterval(metricsTimer); metricsTimer = null;
      cachedMem = null; cachedNet = null; prevNet = null; cpuCache = null;
      return;
    }
    const cs = cpuSnapshot(400);
    if (cs) { cpuCache = cs; cpuCacheAt = Date.now(); }
    // Windows 上采样要起一次 PowerShell（实测 0.9~2s，高负载时更久）。
    // 原来 900ms 阈值 + 1.5s 轮询 = 每个请求都重新采样，进程堆到十几个后整体卡死，
    // 表现为同一接口 0.0016s 与 30s 超时交替出现。这里放宽到 2.5s 复用缓存。
    if (Date.now() - Math.min(cachedMemAt || 0, cachedNetAt || 0) >= (IS_WIN ? 2500 : 800)) await sampleMemNet();
  };
  metricsTimer = setInterval(step, 1000);
  step();
  if (procTimer) return;
  procTimer = setInterval(() => {
    if (Date.now() - lastRequestAt > 60000) { clearInterval(procTimer); procTimer = null; return; }
    if (procSampleWanted > Date.now()) tickProcesses();
  }, 2000);
  if (!procSamples.length) tickProcesses(); // 建立基线，供进程数与首次差值使用
}

// 单次进程采样在 Windows 上要 ~4s。若前端 2.5s 轮询时每次都触发、且并发请求各采各的，
// 采样会互相叠加把机器拖垮、接口迟迟不返回。这里用 inflight 让并发请求共用同一次采样。
let procInflight = null;
async function ensureProcsFresh() {
  const last = procSamples.length ? procSamples[procSamples.length - 1].t : 0;
  const need = IS_WIN ? 1 : 2;
  if (procSamples.length >= need && Date.now() - last < 4000) return;
  if (procInflight) return procInflight;
  procInflight = (async () => {
    try {
      await tickProcesses();
      // Unix 需要第二个采样点做 CPU 差分；Windows 单次即可
      if (!IS_WIN) { await new Promise((r) => setTimeout(r, 400)); await tickProcesses(); }
    } finally { procInflight = null; }
  })();
  return procInflight;
}

async function ensureFreshSamples(wantProcs) {
  ensureSampler();
  if (!cachedMem || Date.now() - cachedMemAt > (IS_WIN ? 2500 : 2000)) await sampleMemNet();
  freshCpu();
  if (wantProcs) {
    procSampleWanted = Date.now() + 30000;
    await ensureProcsFresh();
  }
}

// ---------------------------------------------------------------- HTTP
let TOKEN = ARGS.token || process.env.FLEET_TOKEN || '';

function authorized(req) {
  if (!TOKEN) return false;
  const h = req.headers['x-fleet-token'] || '';
  const auth = req.headers['authorization'] || '';
  return h === TOKEN || auth === 'Bearer ' + TOKEN || auth === TOKEN;
}

function send(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'x-fleet-token,authorization,content-type',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

const modelSamples = new Map();
let modelSnapshot = [];
let modelSampleAt = 0;
let modelSampleJob = null;

function modelServiceStatus(port, endpoint, key) {
  return new Promise((resolve) => {
    const headers = key ? { Authorization: 'Bearer ' + key } : {};
    const req = http.get({ hostname: '127.0.0.1', port, path: endpoint, headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
        if (body.length > 262144) req.destroy();
      });
      res.on('end', () => resolve({ code: res.statusCode, data: jsonOrNull(body) }));
      res.on('error', () => resolve({}));
      res.on('aborted', () => resolve({}));
    });
    req.setTimeout(900, () => req.destroy());
    req.on('error', () => resolve({}));
  });
}

async function llamaSlotActivity(port, model, key) {
  const endpoint = model ? '/slots?model=' + encodeURIComponent(model) : '/slots';
  const { data } = await modelServiceStatus(port, endpoint, key);
  if (!Array.isArray(data)) return [];
  const active = data.filter((slot) => slot.is_processing === true).length;
  return active ? [{ name: model, state: 'active', active }] : [];
}

async function sampleModelServices() {
  if (!IS_MAC && !IS_WIN) return undefined;
  if (!modelSampleJob && Date.now() - modelSampleAt >= (IS_WIN ? 1800 : 3000)) {
    modelSampleJob = (async () => {
      const file = path.join(os.homedir(), '.fleet-monitor', 'model-services.json');
      let services;
      try { services = JSON.parse(await fs.promises.readFile(file, 'utf8')); } catch (_) { return []; }
      const snapshots = await Promise.all(services.map(async ({ port, name, key, type }) => {
        if (type === 'llama-router') {
          const { data } = await modelServiceStatus(port, '/models', key);
          const loaded = (data?.data || []).filter((model) => model.status?.value === 'loaded');
          return (await Promise.all(loaded.map((model) => llamaSlotActivity(port, model.id, key)))).flat();
        }
        if (type === 'llama') {
          const { data } = await modelServiceStatus(port, '/slots', key);
          const active = Array.isArray(data) ? data.filter((slot) => slot.is_processing === true).length : 0;
          return active ? { name, state: 'active', active } : [];
        }
        const { code, data } = await modelServiceStatus(port, '/api/status', key);
        if (code !== 200 || !Number.isFinite(data?.active_requests)) {
          modelSamples.delete(port);
          const { data: health } = await modelServiceStatus(port, '/health');
          const pool = health?.engine_pool;
          return { name, state: pool ? 'unknown' : 'unavailable', loaded: pool?.loaded_count, memory: pool?.current_model_memory };
        }
        const now = Date.now();
        const previous = modelSamples.get(port);
        const tokens = data.total_completion_tokens;
        const rate = previous && tokens >= previous.tokens && data.uptime_seconds >= previous.uptime
          ? (tokens - previous.tokens) * 1000 / (now - previous.now) : null;
        modelSamples.set(port, { now, tokens, uptime: data.uptime_seconds });
        const state = data.active_requests > 0 ? 'active' : data.models_loading > 0 ? 'loading'
          : data.waiting_requests > 0 ? 'queued' : data.models_loaded > 0 ? 'idle' : 'unloaded';
        return {
          name, state, active: data.active_requests, queued: data.waiting_requests,
          loaded: data.models_loaded, memory: data.model_memory_used,
          completedTokensPerSecond: rate,
        };
      }));
      return snapshots.flat();
    })().then((data) => { modelSnapshot = data; }, () => { modelSnapshot = []; })
      .finally(() => { modelSampleAt = Date.now(); modelSampleJob = null; });
  }
  if (modelSampleJob) await modelSampleJob;
  return modelSnapshot;
}

async function buildMetrics() {
  await ensureFreshSamples(false);
  const cpuSnap = freshCpu();
  const net = cachedNet || { up: 0, down: 0, totalUp: 0, totalDown: 0, ifaces: [] };
  const [sys, disks, gpu, modelServices] = await Promise.all([getSysInfo(), getDisks(), getGpu(), sampleModelServices()]);
  const mem = cachedMem || (await memSnapshot());
  return {
    t: Date.now(),
    version: VERSION,
    sys,
    cpu: cpuSnap,
    mem,
    disks,
    net,
    gpu,
    modelServices,
    procCount: procSamples.length ? procSamples[procSamples.length - 1].list.length : 0,
  };
}

// ---------------------------------------------------------------- 转发
// 手机等进不了内网的客户端，可以让能进内网的这台机器代转一次探针请求：
// 只允许私有网段 + 探针的三个只读接口，避免把探针变成任意 SSRF 代理。

// ---------------------------------------------------------------- 谁在用
// 按用户汇总进程数 / CPU / 内存，并列出登录会话。控制台每 20s 取一次，
// 用来回答“这台机器现在是谁在用”，不必翻进程列表。
async function sampleUsers() {
  const loggedIn = new Set();
  const agg = new Map();
  try {
    if (IS_WIN) {
      // Windows 逐进程取 owner 开销太大：这里只报登录会话，进程级用户仍在进程列表里
      const r = await sh('query', ['user'], 5000);
      r.out.split('\n').forEach((line) => {
        const m = /^>?\s*([^\s>]+)\s+/.exec(line.trim());
        if (m && !/^(用户名|USERNAME)$/i.test(m[1])) loggedIn.add(m[1].replace(/^.*\\/, ''));
      });
      return { users: [], loggedIn: Array.from(loggedIn) };
    }
    const w = await sh('who', [], 4000);
    w.out.split('\n').forEach((line) => {
      const u = (line.trim().split(/\s+/)[0] || '').trim();
      if (u) loggedIn.add(u);
    });
    const r = await sh('ps', ['-eo', 'user=,pcpu=,rss='], 8000);
    const ncpu = (os.cpus() || []).length || 1;
    r.out.split('\n').forEach((line) => {
      const p = line.trim().split(/\s+/);
      if (p.length < 3) return;
      const user = p[0];
      const cur = agg.get(user) || { user, procs: 0, cpuPct: 0, rss: 0 };
      cur.procs += 1;
      cur.cpuPct += num(p[1]) / ncpu;   // ps 的 %CPU 是单核口径，除以核数换成整机占比
      cur.rss += num(p[2]) * 1024;      // 含共享页，作为量级参考
      agg.set(user, cur);
    });
  } catch (_) {}
  const users = Array.from(agg.values())
    .filter((u) => u.procs > 0)
    .sort((a, b) => b.cpuPct - a.cpuPct || b.rss - a.rss)
    .slice(0, 12);
  return { users, loggedIn: Array.from(loggedIn) };
}
const getUsers = cached(sampleUsers, 20 * 1000);

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    lastRequestAt = Date.now();
    if (req.method === 'OPTIONS') return send(res, 204, {});
    if (!authorized(req)) return send(res, 401, { error: 'unauthorized' });
    if (p === '/health') return send(res, 200, { ok: true, host: os.hostname(), version: VERSION, platform: PLATFORM, tokenRequired: !!TOKEN });
    // 让其它机器能直接从本机（控制台）拉取探针文件，省去 U 盘/邮件拷贝：一行命令即可部署
    if (p === '/agent.js') {
      try {
        const src = fs.readFileSync(__filename, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Content-Length': Buffer.byteLength(src),
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': 'x-fleet-token,authorization',
        });
        return res.end(src);
      } catch (e) { return send(res, 500, { error: String((e && e.message) || e) }); }
    }
    if (p === '/metrics') return send(res, 200, await buildMetrics());
    if (p === '/processes') {
      await ensureFreshSamples(true);
      return send(res, 200, processesSnapshot(num(url.searchParams.get('limit'), 200)));
    }
    if (p === '/tailscale') return send(res, 200, await tailscaleStatus());
    if (p === '/users') return send(res, 200, await getUsers());
    return send(res, 404, { error: 'not found' });
  } catch (e) {
    try { send(res, 500, { error: String(e && e.message || e) }); } catch (_) {}
  }
});

// ---------------------------------------------------------------- 自启动安装
const HOME = os.homedir();
const INSTALL_DIR = path.join(HOME, '.fleet-monitor');
const INSTALLED_AGENT = path.join(INSTALL_DIR, 'agent.js');

function install() {
  const port = ARGS.port || 9111;
  const token = TOKEN || '';
  if (!/^[a-f0-9]{32}$/i.test(token)) { console.error('A valid 32-character Fleet Monitor token is required.'); process.exit(2); }
  try { fs.mkdirSync(INSTALL_DIR, { recursive: true }); } catch (_) {}
  try { fs.copyFileSync(__filename, INSTALLED_AGENT); } catch (e) { console.log('复制 agent 失败: ' + e.message); }
  const nodePath = process.execPath;
  const args = [INSTALLED_AGENT, '--port', String(port), '--token', String(token)];
  if (typeof ARGS.bind === 'string') args.push('--bind', ARGS.bind);
  // 反向推送参数也要写进自启项，否则重启后就不再推送了
  if (ARGS.push) {
    args.push('--push', String(ARGS.push));
    if (ARGS['push-interval']) args.push('--push-interval', String(ARGS['push-interval']));
    if (ARGS['push-id']) args.push('--push-id', String(ARGS['push-id']));
  }

  if (IS_WIN) {
    const startup = path.join(process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
    const vbs = path.join(startup, 'FleetMonitorAgent.vbs');
    const cmdArgs = args.map((a) => '"' + a + '"').join(' ');
    const content = 'Set ws = CreateObject("WScript.Shell")\nws.CurrentDirectory = "' + INSTALL_DIR + '"\nws.Run ""' + nodePath + '" ' + cmdArgs + ', 0, False\n';
    try { fs.mkdirSync(startup, { recursive: true }); fs.writeFileSync(vbs, content); } catch (e) { console.log('写入启动项失败: ' + e.message); }
    try { spawn('wscript.exe', [vbs], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch (_) {}
    console.log('已安装 Windows 开机自启: ' + vbs);
  } else if (IS_MAC) {
    const plist = path.join(HOME, 'Library', 'LaunchAgents', 'com.fleetmonitor.agent.plist');
    const content = '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
      '<plist version="1.0"><dict><key>Label</key><string>com.fleetmonitor.agent</string>' +
      '<key>ProgramArguments</key><array>' + [nodePath].concat(args).map((a) => '<string>' + a + '</string>').join('') + '</array>' +
      '<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ProcessType</key><string>Background</string>' +
      '<key>StandardOutPath</key><string>' + path.join(INSTALL_DIR, 'agent.log') + '</string>' +
      '<key>StandardErrorPath</key><string>' + path.join(INSTALL_DIR, 'agent.err.log') + '</string>' +
      '</dict></plist>\n';
    try { fs.mkdirSync(path.dirname(plist), { recursive: true }); fs.writeFileSync(plist, content); } catch (e) { console.log('写入 plist 失败: ' + e.message); }
    // 新版 macOS 上 `launchctl load -w` 已不生效（plist 写对了但服务没装载，表现为端口没人监听）。
    // 优先用 bootstrap gui/<uid>，失败再退回 load -w。
    try {
      const uid = typeof process.getuid === 'function' ? String(process.getuid()) : '';
      const q = '"' + plist + '"';
      const script = [
        'launchctl bootout gui/' + uid + '/com.fleetmonitor.agent 2>/dev/null',
        'launchctl unload -w ' + q + ' 2>/dev/null',
        'launchctl enable gui/' + uid + '/com.fleetmonitor.agent 2>/dev/null',
        'launchctl bootstrap gui/' + uid + ' ' + q + ' 2>/dev/null || launchctl load -w ' + q,
      ].join('; ');
      execFileSync('/bin/sh', ['-c', script], { timeout: 15000, stdio: 'ignore' });
    } catch (e) { console.log('launchctl 装载失败（可手动执行 launchctl bootstrap gui/$UID ' + plist + '）: ' + e.message); }
    console.log('已安装 macOS LaunchAgent: ' + plist);
  } else {
    const dir = path.join(HOME, '.config', 'systemd', 'user');
    const unit = path.join(dir, 'fleet-monitor-agent.service');
    const content = '[Unit]\nDescription=Fleet Monitor Agent\nAfter=network.target\n\n[Service]\nExecStart=' + nodePath + ' ' + args.join(' ') + '\nRestart=always\n\n[Install]\nWantedBy=default.target\n';
    try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(unit, content); } catch (e) { console.log('写入 service 失败: ' + e.message); }
    try { execFile('systemctl', ['--user', 'enable', '--now', 'fleet-monitor-agent.service'], () => {}); } catch (_) {}
    console.log('已安装 systemd 用户服务: ' + unit);
  }
  console.log('探针部署完成，监听端口 ' + port);
}

function uninstall() {
  try {
    if (IS_WIN) {
      const vbs = path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'FleetMonitorAgent.vbs');
      if (fs.existsSync(vbs)) fs.unlinkSync(vbs);
    } else if (IS_MAC) {
      const plist = path.join(HOME, 'Library', 'LaunchAgents', 'com.fleetmonitor.agent.plist');
      if (fs.existsSync(plist)) { try { execFile('launchctl', ['unload', plist], () => {}); } catch (_) {} fs.unlinkSync(plist); }
    } else {
      try { execFile('systemctl', ['--user', 'disable', '--now', 'fleet-monitor-agent.service'], () => {}); } catch (_) {}
      const unit = path.join(HOME, '.config', 'systemd', 'user', 'fleet-monitor-agent.service');
      if (fs.existsSync(unit)) fs.unlinkSync(unit);
    }
  } catch (e) { console.log('卸载失败: ' + e.message); }
  console.log('已卸载开机自启');
}

function exportTo(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, 'fleet-agent.js');
    fs.copyFileSync(__filename, dest);
    console.log('已导出: ' + dest);
  } catch (e) { console.log('导出失败: ' + e.message); }
}

// ---------------------------------------------------------------- 导出 API（供 App 进程内直连，绕过回环 TCP）
module.exports = {
  start(opts) {
    if (opts && opts.token) TOKEN = String(opts.token);
    ensureSampler();
    sampleMemNet(); getSysInfo(); getDisks(); getGpu(); // 预热
  },
  health: () => ({ ok: true, host: os.hostname(), version: VERSION, platform: PLATFORM, tokenRequired: !!TOKEN }),
  metrics: buildMetrics,
  processes: async (limit) => { await ensureFreshSamples(true); return processesSnapshot(num(limit, 200)); },
  tailscale: tailscaleStatus,
  users: getUsers,
};

// ---------------------------------------------------------------- 反向推送
// 有些机器挡住了一切入站连接（macOS「Shields up」/ 防火墙），外面连不进去。
// 让那台机器的探针主动把快照 POST 到控制台：node agent.js --push http://<控制台>:9112/push
// 控制台侧由 App 的 /push 接收，并在直连失败时用这份数据顶上。
function startPusher(url, intervalMs, id) {
  const target = String(url);
  const pushId = String(id || os.hostname());
  let fails = 0;
  const send = async () => {
    try {
      const [metrics, users] = await Promise.all([buildMetrics(), getUsers()]);
      const ips = [];
      try {
        Object.values(os.networkInterfaces()).forEach((arr) => (arr || []).forEach((i) => {
          if (!i.internal && i.address) ips.push(String(i.address).split('%')[0]);
        }));
      } catch (_) {}
      const payload = JSON.stringify({
        id: pushId, host: os.hostname(), ips, platform: PLATFORM, t: Date.now(), metrics, users,
      });
      await new Promise((resolve) => {
        try {
          const u = new URL(target);
          const req = http.request({
            hostname: u.hostname, port: u.port || 80, path: u.pathname + u.search, method: 'POST', timeout: 15000,
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'x-fleet-token': TOKEN },
          }, (r) => { r.resume(); r.on('end', resolve); r.on('error', resolve); });
          req.on('timeout', () => { req.destroy(new Error('push timeout')); resolve(); });
          req.on('error', () => { fails += 1; resolve(); });
          req.write(payload);
          req.end();
        } catch (_) { resolve(); }
      });
      if (fails && fails % 20 === 1) console.log('[fleet-agent] 推送失败 ' + fails + ' 次：' + target);
    } catch (_) {}
  };
  console.log('[fleet-agent] 反向推送已启用 → ' + target + '（间隔 ' + Math.round(intervalMs / 1000) + 's，id=' + pushId + '）');
  send();
  const timer = setInterval(send, Math.max(1000, intervalMs));
  timer.unref && timer.unref();
}

// ---------------------------------------------------------------- 启动（独立运行时）
if (require.main === module) {
  if (ARGS.install) { install(); process.exit(0); }
  if (ARGS.uninstall) { uninstall(); process.exit(0); }
  if (ARGS.export && typeof ARGS.export === 'string') { exportTo(ARGS.export); process.exit(0); }
  if (ARGS.help) {
    console.log('Fleet Monitor Agent ' + VERSION + '\n用法: node agent.js [--port 9111] [--token TOKEN] [--bind 0.0.0.0] [--install|--uninstall|--export DIR]');
    process.exit(0);
  }

  const PORT = num(ARGS.port, 9111);
  if (!/^[a-f0-9]{32}$/i.test(TOKEN)) { console.error('Set FLEET_TOKEN or --token to the 32-character token from Fleet Monitor.'); process.exit(2); }
  const BIND = typeof ARGS.bind === 'string' ? ARGS.bind : '0.0.0.0';
  ensureSampler();
  if (typeof ARGS.push === 'string') startPusher(ARGS.push, num(ARGS['push-interval'], 3000), ARGS['push-id']);
  server.listen(PORT, BIND, () => {
    console.log('[fleet-agent] ' + os.hostname() + ' 监听 http://' + BIND + ':' + PORT + '  (token: ' + (TOKEN ? '已启用' : '未启用') + ')');
    // 预热：提前填充缓存，让首次 /metrics 请求也能毫秒级返回
    sampleMemNet(); getSysInfo(); getDisks(); getGpu();
  });
  server.on('error', (e) => { console.error('[fleet-agent] 启动失败: ' + e.message); process.exit(1); });
}
