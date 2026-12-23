(function () {
  "use strict";
  var apiRoot = localStorage.getItem("fleet-controller") || "";
  var token = localStorage.getItem("fleet-controller-token") || "";
  var zoomKey = "fleet-monitor-android-zoom";
  var savedZoom = Number(localStorage.getItem(zoomKey)) || 1;
  var coreKey = "fleet.perCore";
  if (localStorage.getItem(coreKey) === null) localStorage.setItem(coreKey, "0");
  var currentState = { ts: Date.now(), interval: 3000, machines: [] };
  var currentConfig = { token: token, port: 9111, apiPort: 9112, interval: 3000, machines: [], autoDiscover: false, launchAtLogin: false, zoom: savedZoom };

  function applyPageZoom(value) {
    var zoom = Math.round(Math.min(2.5, Math.max(0.6, Number(value) || 1)) * 100) / 100;
    currentConfig.zoom = zoom;
    localStorage.setItem(zoomKey, String(zoom));
    if (document.body) document.body.style.zoom = String(zoom);
    var label = document.getElementById("androidZoomValue");
    if (label) label.textContent = Math.round(zoom * 100) + "%";
    return zoom;
  }

  function requestZoom(delta) {
    var next = currentConfig.zoom + delta;
    if (typeof window.fleetAndroidApplyZoom === "function") window.fleetAndroidApplyZoom(next, true);
    else applyPageZoom(next);
  }

  function bindZoomControls() {
    var out = document.getElementById("androidZoomOut");
    var reset = document.getElementById("androidZoomReset");
    var plus = document.getElementById("androidZoomIn");
    if (out) out.addEventListener("click", function () { requestZoom(-0.1); });
    if (reset) reset.addEventListener("click", function () { requestZoom(1 - currentConfig.zoom); });
    if (plus) plus.addEventListener("click", function () { requestZoom(0.1); });
    applyPageZoom(currentConfig.zoom);
  }

  async function request(path) {
    if (!apiRoot || !token) throw new Error("请先配对控制台");
    var response = await fetch(apiRoot + path, {
      method: "GET",
      headers: { "x-fleet-token": token },
      cache: "no-store"
    });
    if (!response.ok) throw new Error("HTTP " + response.status);
    return response.json();
  }

  function rememberState(state) {
    currentState = state || { ts: Date.now(), interval: 3000, machines: [] };
    currentConfig.interval = Number(currentState.interval) || 3000;
    currentConfig.machines = (currentState.machines || []).map(function (machine) {
      return {
        id: machine.id,
        name: machine.name,
        ip: machine.ip,
        port: machine.port || 9111,
        enabled: machine.enabled !== false,
        os: machine.data && machine.data.sys ? machine.data.sys.osName : "",
        gpuName: machine.gpuName || ""
      };
    });
    return currentState;
  }

  async function getState() {
    return rememberState(await request("/fleet/state"));
  }

  async function getConfig() {
    try { await getState(); } catch (error) { console.warn("Fleet Monitor console is offline", error); }
    applyPageZoom(currentConfig.zoom);
    return Object.assign({}, currentConfig, { machines: currentConfig.machines.map(function (m) { return Object.assign({}, m); }) });
  }

  function onState(callback) {
    var stopped = false;
    var inFlight = false;
    var timer = setInterval(async function () {
      if (stopped || inFlight) return;
      inFlight = true;
      try { callback(await getState()); }
      catch (error) { console.warn("Fleet Monitor refresh failed", error); }
      finally { inFlight = false; }
    }, 3000);
    return function () { stopped = true; clearInterval(timer); };
  }

  async function getProcesses(id) {
    var machine = currentConfig.machines.find(function (entry) { return entry.id === id; });
    if (!machine) return { list: [], count: 0, error: "Unknown machine" };
    return request("/fleet/processes?id=" + encodeURIComponent(machine.id) + "&limit=300");
  }

  window.fleet = {
    readOnly: true,
    getConfig: getConfig,
    saveConfig: async function () { return { ok: true }; },
    setAutoLaunch: async function () {},
    getState: async function () {
      try { return await getState(); }
      catch (error) { console.warn("Fleet Monitor initial load failed", error); return currentState; }
    },
    pollNow: async function () {
      try { return await getState(); }
      catch (error) { return currentState; }
    },
    onState: onState,
    onConfig: function () { return function () {}; },
    onWinState: function () { return function () {}; },
    testMachine: async function (machine) {
      try {
        var response = await fetch("http://" + machine.ip + ":" + (machine.port || 9111) + "/health", {
          headers: { "x-fleet-token": token }, cache: "no-store"
        });
        return { ok: response.ok, info: response.ok ? await response.json() : null, error: response.ok ? null : "HTTP " + response.status };
      } catch (error) { return { ok: false, error: String(error.message || error) }; }
    },
    diagMachine: async function (machine) {
      var result = await this.testMachine(machine);
      return { health: result.ok, advice: result.ok ? "探针连接正常" : "请检查 Tailscale 连接和探针状态" };
    },
    getProcesses: getProcesses,
    killProcess: async function () { return { ok: false, error: "手机端为只读查看" }; },
    discover: async function () { return { ok: false, error: "手机端不支持设备发现" }; },
    exportAgent: async function () { return { ok: false, error: "手机端不支持导出探针" }; },
    exportInstallScripts: async function () { return { ok: false, error: "手机端不支持导出脚本" }; },
    revealAgent: function () {},
    openPath: function () {},
    min: function () {},
    max: function () {},
    close: function () {},
    getZoom: async function () { return currentConfig.zoom; },
    setZoom: async function (value) { return applyPageZoom(value); }
  };
  bindZoomControls();
  var pairing = document.getElementById("androidPairing");
  var form = document.getElementById("androidPairForm");
  var status = document.getElementById("androidPairStatus");
  document.getElementById("androidPair").onclick = function () {
    form.elements.controller.value = apiRoot;
    pairing.classList.remove("hidden");
  };
  document.getElementById("androidPairCancel").onclick = function () { pairing.classList.add("hidden"); };
  form.onsubmit = async function (event) {
    event.preventDefault();
    var next;
    try {
      next = new URL(form.elements.controller.value.trim());
      if (!["http:", "https:"].includes(next.protocol) || next.username || next.password ||
          next.pathname !== "/" || next.search || next.hash) throw new Error("请输入完整控制台地址，例如 http://设备地址:9112");
      var secret = form.elements.token.value.trim();
      if (!/^[a-f0-9]{32}$/i.test(secret)) throw new Error("令牌须为 32 位十六进制字符");
      status.textContent = "正在检查连接…";
      var abort = new AbortController();
      var timer = setTimeout(function () { abort.abort(); }, 5000);
      try {
        var response = await fetch(next.origin + "/fleet/health", {
          headers: { "x-fleet-token": secret }, signal: abort.signal, redirect: "error"
        });
        if (!response.ok || !(await response.json()).ok) throw new Error("配对失败，请检查地址和令牌");
      } finally { clearTimeout(timer); }
      localStorage.setItem("fleet-controller", next.origin);
      localStorage.setItem("fleet-controller-token", secret);
      location.reload();
    } catch (error) { status.textContent = error.name === "AbortError" ? "连接超时，请检查组网和控制台" : error.message; }
  };
  if (!apiRoot) document.getElementById("androidPair").click();
})();