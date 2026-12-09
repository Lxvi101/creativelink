/* CreativeLink CEP panel (After Effects, Illustrator, Photoshop).
 * Shows the hub's web panel in its in-app layout (http://127.0.0.1:61813/?host=<app>) and, while the hub isn't
 * running, a short message with a "Start CreativeLink" button that starts it (js/hub.cjs, through CEP's Node). */
(function () {
  "use strict";
  var POLL_MS = 2000;
  var cep = window.__adobe_cep__;
  var nodeRequire = typeof window.require === "function" ? window.require : window.cep_node && window.cep_node.require;
  var extDir = decodeURIComponent(location.pathname).replace(/\/[^\/]*$/, "");
  if (/^\/[A-Za-z]:\//.test(extDir)) extDir = extDir.slice(1); // file:///C:/... on Windows

  var hub = null;
  try {
    hub = nodeRequire(extDir + "/js/hub.cjs");
  } catch (e) {
    console.error("CreativeLink: Node isn't available in this panel", e);
  }
  var $ = function (id) { return document.getElementById(id); };
  var frame = $("frame");
  var local = hub ? hub.readLocal(extDir) : {};
  var port = Number(local.port) || 61813;

  function hostEnv() {
    try { return JSON.parse(cep.getHostEnvironment()); } catch (e) { return {}; }
  }
  var env = hostEnv();
  var HOSTS = { AEFT: "ae", ILST: "ai", PHXS: "ps", PHSP: "ps" };
  var host = HOSTS[String(env.appName || "").toUpperCase()] || null;
  document.title = "CreativeLink" + (env.appName ? " :: " + env.appName : "");

  // ---- theme: follow the app's panel colour -----------------------------------------------------
  var bg = null;
  function applyTheme() {
    bg = hub ? hub.skinHex(hostEnv()) : null;
    if (!bg) return;
    var n = parseInt(bg, 16);
    var lum = (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
    document.documentElement.setAttribute("data-theme", lum < 0.5 ? "dark" : "light");
    document.documentElement.style.setProperty("--bg", "#" + bg);
    if (!frame.hidden && frame.contentWindow) {
      frame.contentWindow.postMessage({ type: "creativelink:theme", bg: bg }, "http://127.0.0.1:" + port);
    }
  }
  applyTheme();
  if (cep && cep.addEventListener) cep.addEventListener("com.adobe.csxs.events.ThemeColorChanged", applyTheme);

  // ---- views --------------------------------------------------------------------------------------
  var view = null;
  function show(name) {
    if (view === name) return;
    view = name;
    frame.hidden = name !== "frame";
    $("checking").hidden = name !== "checking";
    $("offline").hidden = name !== "offline";
  }
  function url() {
    if (hub) return hub.panelUrl(port, host, bg);
    return "http://127.0.0.1:" + port + "/" + (host ? "?host=" + host : "");
  }

  var misses = 0;
  var starting = false;
  function probe() {
    if (hub) return hub.probe(port, 1500).then(function (apps) { return !!apps; });
    // no Node: an opaque request at least tells whether something listens
    return fetch("http://127.0.0.1:" + port + "/api/apps", { mode: "no-cors", cache: "no-store" })
      .then(function () { return true; }, function () { return false; });
  }
  function check() {
    return probe().then(function (ok) {
      if (ok) {
        misses = 0;
        if (view !== "frame") {
          frame.src = url();
          show("frame");
        }
      } else {
        misses++;
        // right after opening, one miss is enough; later allow one blip (e.g. the hub restarting)
        if (!starting && (view === "checking" || misses >= 2)) show("offline");
      }
    });
  }

  if (!hub) {
    $("start").hidden = true;
    $("offline-text").textContent = "This panel can't start CreativeLink by itself here. Start the hub, and the panel connects on its own.";
  }
  $("start").addEventListener("click", function () {
    if (!hub || starting) return;
    starting = true;
    var btn = $("start");
    var err = $("start-error");
    btn.disabled = true;
    btn.textContent = "Starting…";
    err.hidden = true;
    hub.startHub(extDir, { port: port }).then(function (r) {
      starting = false;
      btn.disabled = false;
      btn.textContent = "Start CreativeLink";
      if (r.ok) return check();
      err.textContent = r.message + (r.log ? " Log: " + r.log.replace(/^\/Users\/[^\/]+/, "~") : "");
      err.hidden = false;
    });
  });

  // ---- panel menu ---------------------------------------------------------------------------------
  try {
    cep.invokeSync("setPanelFlyoutMenu",
      '<Menu><MenuItem Id="reload" Label="Reload panel" Enabled="true" Checked="false"/>' +
      '<MenuItem Id="browser" Label="Open in browser" Enabled="true" Checked="false"/></Menu>');
    cep.addEventListener("com.adobe.csxs.events.flyoutMenuClicked", function (ev) {
      var data = ev && ev.data;
      if (typeof data === "string") { try { data = JSON.parse(data); } catch (e) { data = { menuId: data }; } }
      var id = data && (data.menuId || data.menuName);
      if (id === "reload" || id === "Reload panel") location.reload();
      else if (id === "browser" || id === "Open in browser") openInBrowser("http://127.0.0.1:" + port + "/");
    });
  } catch (e) {}
  function openInBrowser(u) {
    try {
      if (window.cep && window.cep.util && window.cep.util.openURLInDefaultBrowser) return window.cep.util.openURLInDefaultBrowser(u);
      nodeRequire("child_process").spawn(process.platform === "win32" ? "explorer" : "open", [u], { detached: true, stdio: "ignore" }).unref();
    } catch (e) {}
  }

  show("checking");
  check();
  setInterval(check, POLL_MS);
})();
