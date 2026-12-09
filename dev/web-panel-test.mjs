#!/usr/bin/env node
// Tests the hub's web panel (web/index.html) in both layouts: the full panel (/) and the in-app layout
// (/?host=ae|ai|ps) that the CEP/UXP panels show. The inline script runs in a vm context with a small fake DOM;
// fetch is a mock of the hub API (/api/apps, /api/support, /api/settings, /api/transfer, /api/tool), so this test
// never talks to a real hub or app.
// Run: node dev/web-panel-test.mjs
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const HTML = readFileSync(join(ROOT, "web", "index.html"), "utf8");
const SCRIPT = HTML.match(/<script>([\s\S]*?)<\/script>/)[1];

let step = 0;
function ok(cond, msg) {
  if (!cond) throw new Error("FAIL: " + msg);
  console.log(`  ok  ${++step}. ${msg}`);
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const flush = async (n = 6) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

// --- fake DOM ------------------------------------------------------------------------------------

class El {
  constructor(tag, doc) {
    this.tagName = tag.toUpperCase();
    this.doc = doc;
    this.children = [];
    this.parentNode = null;
    this.attrs = {};
    this.listeners = {};
    this.style = { props: {}, setProperty(k, v) { this.props[k] = v; } };
    this._text = "";
    this.className = "";
    this.id = "";
    this.title = "";
    this.hidden = false;
    this.disabled = false;
    this.value = "";
    this.checked = false;
    this.open = false;
  }
  setAttribute(k, v) {
    v = String(v);
    this.attrs[k] = v;
    if (k === "id") this.id = v;
    else if (k === "class") this.className = v;
    else if (k === "title") this.title = v;
    else if (k === "hidden") this.hidden = true;
    else if (k === "disabled") this.disabled = true;
  }
  getAttribute(k) {
    return k in this.attrs ? this.attrs[k] : null;
  }
  removeAttribute(k) {
    delete this.attrs[k];
  }
  _adopt(k) {
    const n = typeof k === "string" ? this.doc.createTextNode(k) : k;
    if (n.parentNode) n.remove();
    n.parentNode = this;
    return n;
  }
  append(...kids) {
    for (const k of kids) this.children.push(this._adopt(k));
  }
  prepend(...kids) {
    this.children.unshift(...kids.map((k) => this._adopt(k)));
  }
  replaceChildren(...kids) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this.append(...kids);
  }
  remove() {
    if (!this.parentNode) return;
    const sib = this.parentNode.children;
    sib.splice(sib.indexOf(this), 1);
    this.parentNode = null;
  }
  get firstChild() { return this.children[0] || null; }
  get lastChild() { return this.children[this.children.length - 1] || null; }
  get textContent() {
    return this.tagName === "#TEXT" ? this._text : this.children.map((c) => c.textContent).join("");
  }
  set textContent(v) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    if (this.tagName === "#TEXT") this._text = String(v);
    else if (String(v)) this.append(String(v));
  }
  addEventListener(type, fn) {
    (this.listeners[type] = this.listeners[type] || []).push(fn);
  }
  dispatch(type, extra = {}) {
    const ev = { type, target: this, preventDefault() {}, ...extra };
    for (const fn of this.listeners[type] || []) fn(ev);
  }
  click() {
    if (!this.disabled) this.dispatch("click");
  }
  focus() {
    this.doc.activeElement = this;
    this.dispatch("focus");
  }
  blur() {
    if (this.doc.activeElement === this) this.doc.activeElement = null;
    this.dispatch("blur");
  }
  /** depth-first list of this element and its descendants */
  all() {
    const out = [];
    const walk = (n) => {
      if (n.tagName === "#TEXT") return;
      out.push(n);
      n.children.forEach(walk);
    };
    walk(this);
    return out;
  }
  closest(pred) {
    for (let n = this; n; n = n.parentNode) if (pred(n)) return n;
    return null;
  }
  /** hidden itself or inside a hidden element / closed card */
  get shown() {
    return !this.closest((n) => n.hidden);
  }
}

function makeDocument() {
  const doc = { activeElement: null, title: "CreativeLink", listeners: {} };
  doc.createElement = (tag) => new El(tag, doc);
  doc.createTextNode = (text) => {
    const t = new El("#text", doc);
    t._text = text;
    return t;
  };
  doc.documentElement = new El("html", doc);
  doc.body = new El("body", doc);
  doc.documentElement.append(doc.body);
  const main = new El("main", doc);
  main.setAttribute("id", "root");
  main.setAttribute("aria-busy", "true");
  doc.body.append(main);
  doc.getElementById = (id) => doc.documentElement.all().find((n) => n.id === id) || null;
  doc.addEventListener = (type, fn) => (doc.listeners[type] = doc.listeners[type] || []).push(fn);
  return doc;
}

// --- mock hub ------------------------------------------------------------------------------------

const BASE_SETTINGS = {
  targets: { ai: "ps", ps: "ai", ae: "ai", figma: "ae" },
  scale: 2,
  switch: false,
  ae: { groupMode: "split", scaleToComp: false, collapse: false, placeholders: true, assets: "./CreativeLink Assets", comps: true },
};

function makeHub({ settingsApi = true, apps } = {}) {
  const hub = {
    up: true,
    calls: [],
    apps: apps || { ai: { running: true }, ps: { running: true }, ae: { running: true }, figma: { connected: true, name: "Poster.fig" } },
    settings: JSON.parse(JSON.stringify(BASE_SETTINGS)),
    next: {}, // route -> one-shot handler(body) returning a body or a promise of one
  };
  const merge = (base, p) => {
    const out = JSON.parse(JSON.stringify(base));
    for (const [k, v] of Object.entries(p)) out[k] = v && typeof v === "object" ? { ...out[k], ...v } : v;
    return out;
  };
  hub.posts = (path) => hub.calls.filter((c) => c.method === "POST" && c.path === path).map((c) => c.body);
  hub.fetch = async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase();
    const path = new URL(url, "http://127.0.0.1:61813").pathname;
    if (!hub.up) throw new TypeError("Failed to fetch");
    const body = init.body ? JSON.parse(init.body) : undefined;
    const route = `${method} ${path}`;
    hub.calls.push({ method, path, body });
    let status = 200;
    let out;
    if (hub.next[route]) {
      const fn = hub.next[route];
      delete hub.next[route];
      out = await fn(body);
    } else if (route === "GET /api/apps") out = hub.apps;
    else if (route === "GET /api/support") out = { support: null };
    else if (route === "GET /api/settings" && settingsApi) out = { ok: true, settings: hub.settings, file: "/Users/x/.config/creativelink/config.json" };
    else if (route === "POST /api/settings" && settingsApi) {
      hub.settings = merge(hub.settings, body.settings);
      out = { ok: true, settings: hub.settings, file: "/Users/x/.config/creativelink/config.json" };
    } else if (route === "POST /api/transfer") out = { ok: true, summary: `Sent ${body.what} from ${body.from} to ${body.to}`, warnings: [] };
    else if (route === "POST /api/tool") out = { ok: true, summary: `Ran ${body.tool}` };
    else {
      status = 404;
      out = { ok: false, error: { code: "NOT_FOUND", message: `No route for ${route}` } };
    }
    return { ok: status < 400, status, json: async () => JSON.parse(JSON.stringify(out)) };
  };
  return hub;
}

// --- load the panel ------------------------------------------------------------------------------

async function loadPanel(search = "", hubOpts = {}) {
  const hub = makeHub(hubOpts);
  const document = makeDocument();
  const storage = new Map();
  const intervals = [];
  const windowListeners = {};
  const window = {
    addEventListener: (type, fn) => (windowListeners[type] = windowListeners[type] || []).push(fn),
  };
  window.parent = window;
  const ctx = vm.createContext({
    window,
    document,
    location: { search },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    },
    fetch: (...a) => hub.fetch(...a),
    AbortController,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    setInterval: (fn, ms) => intervals.push({ fn, ms }),
    console,
  });
  vm.runInContext(SCRIPT, ctx, { filename: "web/index.html" });
  await flush();
  const root = document.getElementById("root");
  const p = {
    hub, document, storage, root, intervals,
    all: () => root.all(),
    buttons: () => root.all().filter((n) => n.tagName === "BUTTON"),
    button: (text, scope = root) => scope.all().find((n) => n.tagName === "BUTTON" && n.textContent.trim() === text),
    find: (pred) => root.all().find(pred),
    byAttr: (k, v, scope = root) => scope.all().find((n) => n.getAttribute(k) === v),
    async tick() {
      for (const i of intervals) i.fn();
      await flush();
    },
    message(data) {
      for (const fn of windowListeners.message || []) fn({ data, source: window });
    },
    input(labelText) {
      const label = root.all().find((n) => n.tagName === "LABEL" && n.textContent.includes(labelText));
      return label && label.all().find((n) => n.tagName === "INPUT" || n.tagName === "SELECT");
    },
    status: () => document.getElementById("status").textContent,
  };
  return p;
}

const lastPost = (p, path) => p.hub.posts(path).at(-1);
async function clickAndPost(p, el, path) {
  const before = p.hub.posts(path).length;
  el.click();
  await flush();
  const posts = p.hub.posts(path);
  return posts.length > before ? posts.at(-1) : null;
}

/** Accessibility audit: names for every control, labels for every field, valid ARIA references. */
function audit(p, where) {
  const ids = new Set(p.all().map((n) => n.id).filter(Boolean));
  for (const n of p.all()) {
    if (n.tagName === "BUTTON") {
      const name = (n.getAttribute("aria-label") || n.textContent).trim();
      if (!name) throw new Error(`FAIL (${where}): a button has no accessible name`);
      if (n.getAttribute("type") !== "button") throw new Error(`FAIL (${where}): button "${name}" has no type=button`);
    }
    if (n.tagName === "INPUT" || n.tagName === "SELECT") {
      if (!n.getAttribute("aria-label") && !n.closest((x) => x.tagName === "LABEL")) throw new Error(`FAIL (${where}): an ${n.tagName} has no label`);
    }
    for (const k of ["aria-labelledby", "aria-controls"]) {
      const ref = n.getAttribute(k);
      if (ref && !ids.has(ref)) throw new Error(`FAIL (${where}): ${k}="${ref}" points nowhere`);
    }
  }
  const segs = p.all().filter((n) => n.className === "seg");
  for (const s of segs) {
    const pressed = s.children.filter((b) => b.getAttribute("aria-pressed") === "true" && !b.hidden);
    if (pressed.length !== 1) throw new Error(`FAIL (${where}): a segmented control has ${pressed.length} pressed options`);
  }
}

// --- full layout -----------------------------------------------------------------------------------

console.log("full panel (/)");
{
  const p = await loadPanel("");
  ok(p.document.getElementById("hub-text").textContent === "Hub running" && p.root.getAttribute("aria-busy") === null, "polls the hub on load and shows it running");
  ok(p.hub.calls.some((c) => c.path === "/api/settings" && c.method === "GET") && p.hub.calls.some((c) => c.path === "/api/support"), "loads settings and the support matrix once the hub answers");
  ok(p.intervals.length === 1 && p.intervals[0].ms === 2000, "keeps polling every 2 s");
  ok(p.button("2×").getAttribute("aria-pressed") === "true" && p.button("Split").getAttribute("aria-pressed") === "true", "export scale and Ae build mode reflect /api/settings");
  ok(p.input("Switch to the target app").checked === false && p.input("Hidden fill and stroke").checked === true, "toggles reflect /api/settings");
  audit(p, "full");
  ok(true, "accessibility audit: every button/field named, ARIA references valid, one pressed option per segmented control");

  const cell = (from, to) => p.byAttr("aria-label", `${from} to ${to}`);
  let body = await clickAndPost(p, cell("Illustrator", "Photoshop"), "/api/transfer");
  ok(same(body, { from: "ai", to: "ps", what: "layers", raster: false, scale: 2, switch: false }), "a matrix cell posts a transfer with the export scale and switch setting");
  ok(p.status() === "Sent layers from ai to ps" && p.document.getElementById("log").textContent.includes("Sent layers from ai to ps"), "the result shows in the status line and the log");

  p.button("One image").click();
  body = await clickAndPost(p, cell("Photoshop", "After Effects"), "/api/transfer");
  ok(same(body, { from: "ps", to: "ae", what: "layers", raster: true, scale: 2, switch: false, flatten: true, groupMode: "split", comps: true }),
    "\"One image\" sends flatten + raster; Ae targets get the group mode and precomp setting");

  let s = await clickAndPost(p, p.button("4×"), "/api/settings");
  ok(same(s, { settings: { scale: 4 } }) && p.button("4×").getAttribute("aria-pressed") === "true", "export scale 4× is saved to /api/settings");
  const sw = p.input("Switch to the target app");
  sw.checked = true;
  sw.dispatch("change");
  await flush();
  ok(same(lastPost(p, "/api/settings"), { settings: { switch: true } }), "\"Switch to the target app\" is saved to /api/settings");
  s = await clickAndPost(p, p.button("Single"), "/api/settings");
  ok(same(s, { settings: { ae: { groupMode: "single" } } }), "Merge / Split / Single is saved as ae.groupMode");

  p.button("Layers").click();
  body = await clickAndPost(p, cell("Figma", "After Effects"), "/api/transfer");
  ok(body.scale === 4 && body.switch === true && body.groupMode === "single" && !body.flatten && body.raster === false, "later transfers use the new scale, switch and group mode");

  body = await clickAndPost(p, p.button("from Ai"), "/api/transfer");
  ok(same(body, { from: "ai", to: "ae", what: "layers", raster: false, scale: 4, switch: true, groupMode: "single", comps: true, update: true }), "\"Update selected in Ae\" from Ai posts update:true");

  for (const [label, tool] of [["Precomp", "precomp"], ["Decomp", "decomp"], ["Toggle", "toggle"], ["Delete", "delete"]]) {
    const t = await clickAndPost(p, p.button(label), "/api/tool");
    if (!same(t, { app: "ae", tool })) throw new Error(`FAIL: ${label} posted ${JSON.stringify(t)}`);
  }
  ok(p.status() === "Ran delete", "the four group tools post /api/tool {app: ae, tool} and show the summary");

  const target = p.input("Illustrator sends to");
  target.value = "ae";
  target.dispatch("change");
  await flush();
  ok(same(lastPost(p, "/api/settings"), { settings: { targets: { ai: "ae" } } }), "default targets are saved per app");
  const collapse = p.input("Collapse transformations");
  collapse.checked = true;
  collapse.dispatch("change");
  await flush();
  ok(same(lastPost(p, "/api/settings"), { settings: { ae: { collapse: true } } }), "Ae checkboxes are saved under ae.*");
  const assets = p.input("Footage folder");
  assets.focus();
  assets.value = "  ./Footage  ";
  assets.dispatch("change");
  await flush();
  ok(same(lastPost(p, "/api/settings"), { settings: { ae: { assets: "./Footage" } } }), "the footage folder is trimmed and saved");
  p.hub.settings.ae.assets = "./Elsewhere";
  for (let i = 0; i < 5; i++) await p.tick();
  ok(assets.value === "  ./Footage  ", "a settings refresh doesn't overwrite the field while it's being edited");
  assets.blur();
  await p.tick();
  ok(assets.value === "./Elsewhere", "settings changed elsewhere (CLI, other panels) show up on the next refresh");
  ok(p.root.textContent.includes("/Users/x/.config/creativelink/config.json"), "the settings file is named");

  p.hub.next["POST /api/transfer"] = () => ({ ok: false, error: { code: "NO_SELECTION", message: "Select something in Illustrator first." } });
  await clickAndPost(p, cell("Illustrator", "Figma"), "/api/transfer");
  ok(p.status() === "Select something in Illustrator first." && p.document.getElementById("status").className === "status error", "errors show in the status line");
  ok(p.document.getElementById("log").textContent.includes("Illustrator → Figma: Select something in Illustrator first."), "errors are logged with the route");

  let release;
  p.hub.next["POST /api/transfer"] = () => new Promise((r) => (release = r));
  const c = cell("Illustrator", "Photoshop");
  c.click();
  await flush();
  ok(c.getAttribute("aria-busy") === "true" && c.getAttribute("aria-disabled") === "true", "a running transfer marks its cell busy");
  const n = p.hub.posts("/api/transfer").length;
  c.click();
  await flush();
  ok(p.hub.posts("/api/transfer").length === n, "clicking a busy cell doesn't send twice");
  release({ ok: true, summary: "Created 2 layers", warnings: ["Font X missing"] });
  await flush();
  ok(c.getAttribute("aria-busy") === "false" && p.status().startsWith("Created 2 layers (1 warning"), "the cell unlocks and warnings are counted");
  ok(p.document.getElementById("log").textContent.includes("⚠ Font X missing"), "warnings are logged");

  p.hub.apps = { ...p.hub.apps, ps: { running: false } };
  await p.tick();
  ok(c.getAttribute("aria-disabled") === "true" && c.title === "Photoshop isn't running.", "cells for apps that aren't running are disabled with the reason");
  const before = p.hub.calls.length;
  c.click();
  await flush();
  ok(!p.hub.calls.slice(before).some((x) => x.method === "POST"), "a disabled cell sends nothing");

  p.hub.up = false;
  await p.tick();
  ok(p.document.getElementById("hub-text").textContent === "Hub offline" && p.button("Precomp").getAttribute("aria-disabled") === "true", "hub offline: status and disabled buttons");
  ok(p.button("Precomp").title.startsWith("The CreativeLink hub isn't running"), "disabled buttons explain why");
}

console.log("full panel against a hub without /api/settings");
{
  const p = await loadPanel("", { settingsApi: false });
  ok(p.root.textContent.includes("apply to this panel only"), "says settings are local when the hub has no settings API");
  ok(p.button("1×").getAttribute("aria-pressed") === "true", "falls back to the default settings");
  const n = p.hub.posts("/api/settings").length;
  p.button("3×").click();
  await flush();
  ok(p.hub.posts("/api/settings").length === n && JSON.parse(p.storage.get("creativelink.settings")).scale === 3, "changes are kept in this browser instead");
  const body = await clickAndPost(p, p.byAttr("aria-label", "Illustrator to After Effects"), "/api/transfer");
  ok(body.scale === 3 && body.groupMode === "merge", "and still sent with each transfer");
}

// --- in-app layout -------------------------------------------------------------------------------

console.log("in-app panel (?host=ae)");
{
  const p = await loadPanel("?host=ae&bg=323232");
  const html = p.document.documentElement;
  ok(html.getAttribute("data-host") === "ae" && p.document.title === "CreativeLink · After Effects", "host mode is on");
  ok(html.getAttribute("data-theme") === "dark" && html.style.props["--bg"] === "#323232", "?bg= matches the host's panel colour (dark)");
  p.message({ type: "creativelink:theme", bg: "f0f0f0" });
  ok(html.getAttribute("data-theme") === "light" && html.style.props["--bg"] === "#f0f0f0", "theme messages from the CEP frame switch it (light)");

  const kids = p.root.children;
  ok(kids[0].tagName === "HEADER" && kids[2].id === "cards", "the host's transfer cards come first, right under the header and status line");
  const heads = p.all().filter((n) => n.getAttribute("data-peer"));
  ok(same(heads.map((n) => n.getAttribute("data-peer")), ["ai", "ps", "figma"]), "one card per other app (Ai, Ps, Figma), none for Ae itself");
  ok(heads[0].getAttribute("aria-expanded") === "true" && heads[1].getAttribute("aria-expanded") === "false", "the card for the default target (settings.targets.ae = ai) starts open");
  audit(p, "host=ae");
  ok(true, "accessibility audit (host=ae)");

  const card = (k) => p.document.getElementById("card-" + k);
  const visible = (k, dir) => card(k).all().filter((n) => n.getAttribute("data-action") && n.getAttribute("data-action").startsWith(dir + ":") && !n.hidden).map((n) => n.textContent);
  ok(same(visible("ai", "from"), ["Pull selection", "Rasterize", "Update selected", "New comp", "Guides", "Swatches", "Import file"]), "receive buttons from Illustrator (no Frames: Ai has no timeline)");
  ok(same(visible("ai", "to"), ["Push selection", "Rasterize", "New artboard", "Guides"]), "send buttons to Illustrator (no swatches/file: Ae can't read them, no update)");
  ok(same(visible("ps", "from"), ["Pull selection", "Rasterize", "Update selected", "New comp", "Guides", "Swatches", "Import file", "Frames"]), "Photoshop adds timeline Frames");
  ok(same(visible("figma", "from"), ["Pull selection", "Rasterize", "Update selected", "New comp", "Guides", "Swatches"]), "Figma has no file to import");
  const aiCard = card("ai");
  const segLabels = aiCard.all().filter((n) => n.className === "label" && n.textContent === "Ae layers");
  ok(segLabels.length === 1 && segLabels[0].closest((n) => n.getAttribute("role") === "group" && (n.getAttribute("aria-labelledby") || "").startsWith("dir-from")), "Merge / Split / Single sits with the receive buttons");
  ok(!card("ps").shown && aiCard.shown, "only the open card's buttons are shown");

  const act = (k, a) => card(k).all().find((n) => n.getAttribute("data-action") === a);
  let body = await clickAndPost(p, act("ai", "from:layers"), "/api/transfer");
  ok(same(body, { from: "ai", to: "ae", what: "layers", raster: false, scale: 2, switch: false, groupMode: "split", comps: true }), "Pull selection = Ai → Ae with the group mode");
  body = await clickAndPost(p, act("ai", "from:flat"), "/api/transfer");
  ok(body.flatten === true && body.raster === true && body.from === "ai", "Rasterize = the selection as one image");
  body = await clickAndPost(p, act("ai", "from:update"), "/api/transfer");
  ok(body.update === true && body.to === "ae", "Update selected = update:true");
  body = await clickAndPost(p, act("ai", "from:artboard"), "/api/transfer");
  ok(body.what === "artboard" && body.from === "ai", "New comp = artboard from Ai");
  body = await clickAndPost(p, act("ai", "to:layers"), "/api/transfer");
  ok(same(body, { from: "ae", to: "ai", what: "layers", raster: false, scale: 2, switch: false }), "Push selection = Ae → Ai");
  const segSingle = p.button("Single", aiCard);
  ok(same(await clickAndPost(p, segSingle, "/api/settings"), { settings: { ae: { groupMode: "single" } } }), "the card's build mode is the shared setting");

  heads[1].click();
  await flush();
  ok(heads[1].getAttribute("aria-expanded") === "true" && heads[0].getAttribute("aria-expanded") === "false" && p.storage.get("creativelink.peer.ae") === "ps", "clicking another card opens it (one at a time) and is remembered");
  heads[1].click();
  await flush();
  ok(heads.every((n) => n.getAttribute("aria-expanded") === "false"), "clicking the open card closes it");

  const folds = p.all().filter((n) => n.tagName === "DETAILS").map((n) => n.getAttribute("data-fold"));
  ok(same(folds, ["groups", "options", "settings", "log"]), "Groups (Ae only), Options, Settings and Log folds follow the cards");
  const groups = p.all().find((n) => n.getAttribute("data-fold") === "groups");
  ok(!groups.open, "folds start closed");
  groups.open = true;
  groups.dispatch("toggle");
  ok(p.storage.get("creativelink.fold.groups") === "1", "fold state is remembered");
  ok(same(await clickAndPost(p, p.button("Toggle", groups), "/api/tool"), { app: "ae", tool: "toggle" }), "group tools work from the fold");
}

console.log("in-app panel (?host=ai)");
{
  const p = await loadPanel("?host=ai");
  ok(p.document.documentElement.getAttribute("data-theme") === null, "no ?bg: follows the system theme");
  ok(!p.all().some((n) => n.getAttribute("data-fold") === "groups"), "no Groups fold outside After Effects");
  const heads = p.all().filter((n) => n.getAttribute("data-peer"));
  ok(same(heads.map((n) => n.getAttribute("data-peer")), ["ps", "ae", "figma"]) && heads[0].getAttribute("aria-expanded") === "true", "cards Ps, Ae, Figma; the default target (Ps) is open");
  heads[1].click();
  await flush();
  const ae = p.document.getElementById("card-ae");
  const to = ae.all().filter((n) => (n.getAttribute("data-action") || "").startsWith("to:") && !n.hidden).map((n) => n.textContent);
  ok(same(to, ["Push selection", "Rasterize", "Update in Ae", "New comp", "Guides", "Swatches", "Send file"]), "send buttons to Ae include Update in Ae and Send file");
  const seg = ae.all().find((n) => n.className === "label" && n.textContent === "Ae layers");
  ok(seg && seg.closest((n) => (n.getAttribute("aria-labelledby") || "").startsWith("dir-to")), "the build mode sits with the send-to-Ae buttons");
  const body = await clickAndPost(p, ae.all().find((n) => n.getAttribute("data-action") === "to:update"), "/api/transfer");
  ok(same(body, { from: "ai", to: "ae", what: "layers", raster: false, scale: 2, switch: false, groupMode: "split", comps: true, update: true }), "Update in Ae from Illustrator");
  audit(p, "host=ai");
}

console.log("in-app panel (?host=ps)");
{
  const p = await loadPanel("?host=ps", { apps: { ai: { running: true }, ps: { running: true }, ae: { running: false }, figma: { connected: false, name: null } } });
  const heads = p.all().filter((n) => n.getAttribute("data-peer"));
  ok(same(heads.map((n) => n.getAttribute("data-peer")), ["ai", "ae", "figma"]), "cards Ai, Ae, Figma");
  heads[2].click();
  await flush();
  const fig = p.document.getElementById("card-figma");
  const reason = fig.all().find((n) => n.className === "reason");
  ok(reason.textContent.startsWith("Open the CreativeLink plugin in Figma") && !reason.hidden, "a card for an unavailable app says what to do");
  const push = fig.all().find((n) => n.getAttribute("data-action") === "to:layers");
  ok(push.getAttribute("aria-disabled") === "true", "and its buttons are disabled");
  ok(p.document.getElementById("empty").hidden, "no empty-state hint while one app is available");
  p.hub.apps = { ...p.hub.apps, ai: { running: false } };
  await p.tick();
  const empty = p.document.getElementById("empty");
  ok(!empty.hidden && empty.textContent.startsWith("No other apps available"), "empty-state hint when no other app is available");
  audit(p, "host=ps");
}

console.log(`\n${step} checks passed`);
