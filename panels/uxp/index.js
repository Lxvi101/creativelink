// CreativeLink for Photoshop (UXP, manifest v5): a small native panel for Photoshop versions that no longer load CEP
// panels. It talks to the CreativeLink hub over HTTP; the full panel (?host=ps) opens in the browser.
const { shell, storage } = require("uxp");

const HUB = "http://localhost:61813";
const PEERS = [
  { key: "ai", name: "Illustrator" },
  { key: "ae", name: "After Effects" },
  { key: "figma", name: "Figma" },
];
const $ = (id) => document.getElementById(id);
let apps = null;
let busy = false;

function setStatus(text, error) {
  $("status").textContent = text;
  $("status").className = error ? "error" : "";
}

function available(key) {
  const a = apps && apps[key];
  return key === "figma" ? !!(a && a.connected) : !!(a && a.running);
}

function render() {
  const up = !!apps;
  $("hub-dot").className = "dot " + (up ? "on" : "off");
  $("hub-text").textContent = up ? "Hub running" : "Hub offline";
  // style.display rather than the hidden attribute, which UXP doesn't reliably honour
  $("online").style.display = up ? "block" : "none";
  $("offline").style.display = up ? "none" : "block";
  for (const p of PEERS) {
    const on = available(p.key) && available("ps");
    $("state-" + p.key).textContent = available(p.key) ? (p.key === "figma" ? (apps.figma.name || "Connected") : "Running") : (p.key === "figma" ? "Plugin not open" : "Not running");
    for (const b of [$("push-" + p.key), $("pull-" + p.key)]) b.disabled = busy || !on;
  }
}

function buildCards() {
  for (const p of PEERS) {
    const card = document.createElement("div");
    card.className = "card";
    card.innerHTML =
      `<div class="row"><span class="name grow">${p.name}</span><span class="muted" id="state-${p.key}"></span></div>` +
      `<div class="buttons"><button id="push-${p.key}">Push selection</button><button id="pull-${p.key}">Pull selection</button></div>`;
    $("cards").appendChild(card);
    $("push-" + p.key).addEventListener("click", () => transfer("ps", p.key));
    $("pull-" + p.key).addEventListener("click", () => transfer(p.key, "ps"));
  }
}

async function transfer(from, to) {
  if (busy) return;
  busy = true;
  render();
  const flatten = $("flatten").checked;
  setStatus("Working…");
  try {
    // scale, app switching and the After Effects build mode come from the shared settings on the hub
    const res = await fetch(HUB + "/api/transfer", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from, to, what: "layers", raster: flatten, flatten }),
    });
    const r = await res.json();
    if (r.ok) setStatus(r.summary + (r.warnings && r.warnings.length ? ` (${r.warnings.length} warnings)` : ""));
    else setStatus((r.error && r.error.message) || "Failed", true);
  } catch (e) {
    setStatus("The hub is unreachable: " + e.message, true);
  } finally {
    busy = false;
    render();
  }
}

let lastPoll = null; // log hub state changes to Photoshop's UXP log (~/Library/Logs/Adobe/Adobe Photoshop <year>/UXPLogs_*)
async function poll() {
  let why = "";
  try {
    const res = await fetch(HUB + "/api/apps");
    apps = res.ok ? await res.json() : null;
    if (!res.ok) why = "HTTP " + res.status;
  } catch (e) {
    apps = null;
    why = e.message;
  }
  const now = apps ? "up" : "down";
  if (now !== lastPoll) console.log(`CreativeLink panel: hub ${now}${why ? " (" + why + ")" : ""}`);
  lastPoll = now;
  render();
}

async function startHub() {
  // UXP can't spawn processes; open the launcher script that lives next to this plugin in the CreativeLink folder
  try {
    let root = null;
    const folder = await storage.localFileSystem.getPluginFolder();
    try {
      const local = JSON.parse(await (await folder.getEntry("local.json")).read());
      root = local.root;
      // release builds point at the installed copy: "~/.creativelink/current"
      if (root && root.charAt(0) === "~") {
        let home = null;
        try {
          home = require("os").homedir();
        } catch (e2) {}
        if (!home) {
          const m = /^(\/Users\/[^/]+)\//.exec(folder.nativePath);
          home = m ? m[1] : "";
        }
        root = home + root.slice(1);
      }
    } catch (e) {
      root = folder.nativePath.replace(/\/panels\/uxp\/?$/, "");
    }
    await shell.openPath(root + "/panels/start-hub.command");
    setStatus("Starting the hub…");
  } catch (e) {
    setStatus("Couldn't start the hub here. Run: creativelink hub", true);
  }
}

console.log("CreativeLink panel: loaded");
buildCards();
$("open-full").addEventListener("click", () => shell.openExternal(HUB + "/?host=ps"));
$("start").addEventListener("click", startHub);
render();
poll();
setInterval(poll, 2000);
