// Settings, transfer options (group modes, flatten, update, Ae preferences), Ae group tools and the hub's
// /api/settings, /api/tool and switch handling. No Adobe app or Figma needed.
import "./test-env.mjs";
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS, loadSettings, saveSettings, mergeSettings, applySettings, settingFromPath } from "../src/settings.mjs";
import { normalizeOptions, transfer, runTool } from "../src/transfer.mjs";
import { startHub } from "../src/hub/server.mjs";
import { parseArgs } from "../bin/creativelink.mjs";

const tmp = (p) => mkdtempSync(join(tmpdir(), p));

describe("settings", () => {
  test("created with defaults, version-1 flat files still load", () => {
    const dir = tmp("creativelink-set-");
    const file = join(dir, "c", "config.json");
    assert.deepEqual(loadSettings(file), DEFAULT_SETTINGS);
    writeFileSync(file, JSON.stringify({ ai: "figma", ps: "ps", ae: "nonsense" }));
    const s = loadSettings(file);
    assert.deepEqual(s.targets, { ai: "figma", ps: "ai", ae: "ai", figma: "ae" });
    assert.equal(s.ae.groupMode, "merge");
    rmSync(dir, { recursive: true });
  });

  test("partial saves merge, invalid values are ignored", () => {
    const dir = tmp("creativelink-set-");
    const file = join(dir, "config.json");
    saveSettings({ scale: 2, ae: { groupMode: "single", collapse: true } }, file);
    let s = saveSettings({ scale: 99, switch: "yes", ae: { groupMode: "blob", assets: "/tmp/x" } }, file);
    assert.equal(s.scale, 2);
    assert.equal(s.switch, false);
    assert.equal(s.ae.groupMode, "single");
    assert.equal(s.ae.collapse, true);
    assert.equal(s.ae.assets, "/tmp/x");
    s = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(s.targets.ai, "ps");
    rmSync(dir, { recursive: true });
  });

  test("config set paths", () => {
    assert.deepEqual(settingFromPath("ae.groupMode", "single"), { ae: { groupMode: "single" } });
    assert.deepEqual(settingFromPath("scale", "2"), { scale: 2 });
    assert.deepEqual(settingFromPath("switch", "true"), { switch: true });
    assert.equal(mergeSettings(DEFAULT_SETTINGS, settingFromPath("targets.ai", "ae")).targets.ai, "ae");
  });

  test("applySettings fills only what the caller left out", () => {
    const s = mergeSettings(DEFAULT_SETTINGS, { scale: 3, switch: true, ae: { groupMode: "split", placeholders: false } });
    const o = applySettings({ from: "ai", to: "ae" }, s);
    assert.equal(o.scale, 3);
    assert.equal(o.switch, true);
    assert.equal(o.groupMode, "split");
    assert.equal(o.comps, false);
    assert.deepEqual(o.ae, { scaleToComp: false, collapse: false, placeholders: false, assets: "./CreativeLink Assets" });
    const explicit = applySettings({ from: "ai", to: "ae", scale: 1, groupMode: "single", switch: false, comps: false }, s);
    assert.equal(explicit.scale, 1);
    assert.equal(explicit.groupMode, "single");
    assert.equal(explicit.switch, false);
    assert.equal(explicit.comps, false);
    assert.equal(applySettings({ from: "ai", to: "ps" }, s).groupMode, undefined);
  });
});

describe("transfer options", () => {
  test("group modes, flatten, update", () => {
    assert.equal(normalizeOptions({ from: "ai", to: "ae", groupMode: "single" }).groupMode, "single");
    assert.throws(() => normalizeOptions({ from: "ai", to: "ae", groupMode: "blob" }), (e) => e.code === "BAD_ARGS");
    const f = normalizeOptions({ from: "ps", to: "ai", flatten: true });
    assert.equal(f.raster, true);
    assert.equal(f.flatten, true);
    assert.equal(normalizeOptions({ from: "ai", to: "ae", update: true }).update, true);
    assert.throws(() => normalizeOptions({ from: "ai", to: "ps", update: true }), (e) => e.code === "UNSUPPORTED");
    assert.throws(() => normalizeOptions({ from: "ai", to: "ae", update: true, what: "guides" }), (e) => e.code === "BAD_ARGS");
  });

  test("readers get target + flatten; the Ae builder gets update and its preferences", async () => {
    const calls = [];
    const runScript = async (app, script, args) => {
      calls.push({ app, script, args });
      if (script.endsWith("-read.jsx")) return { format: "creativelink/2", kind: "layers", source: "illustrator", unit: "pt", artboard: { name: "A", width: 10, height: 10 }, nodes: [] };
      return { created: 0 };
    };
    const work = tmp("creativelink-work-");
    await transfer(
      { from: "ai", to: "ae", flatten: true, update: true, groupMode: "single", ae: { collapse: true, assets: "/tmp/a", bogus: 1 } },
      { runScript, makeWorkDir: () => work },
    );
    const read = calls.find((c) => c.script === "ai-read.jsx").args;
    assert.equal(read.target, "ae");
    assert.equal(read.flatten, true);
    assert.equal(read.raster, true);
    const build = calls.find((c) => c.script === "ae-build.jsx").args;
    assert.equal(build.update, true);
    assert.equal(build.groupMode, "single");
    assert.equal(build.collapse, true);
    assert.equal(build.assets, "/tmp/a");
    assert.equal(build.bogus, undefined);
  });

  test("Ae group tools run ae-tools.jsx", async () => {
    const calls = [];
    const r = await runTool(
      { app: "ae", tool: "precomp" },
      {
        runScript: async (app, script, args) => {
          calls.push({ app, script, args });
          return { summary: "Precomposed 2 layers", warnings: ["w"] };
        },
        makeWorkDir: () => tmp("creativelink-work-"),
      },
    );
    assert.deepEqual(calls.map((c) => [c.app, c.script, c.args.tool, c.args.collapse]), [["ae", "ae-tools.jsx", "precomp", undefined]]);
    assert.equal(r.summary, "Precomposed 2 layers");
    assert.deepEqual(r.warnings, ["w"]);
    await assert.rejects(runTool({ app: "ae", tool: "explode" }), (e) => e.code === "BAD_ARGS");
    await assert.rejects(runTool({ app: "ps", tool: "precomp" }), (e) => e.code === "UNSUPPORTED");
  });
});

describe("CLI flags", () => {
  test("--single/--split/--merge are exclusive; --flatten and --update parse", () => {
    assert.equal(parseArgs(["ai2ae", "--single"]).single, true);
    assert.equal(parseArgs(["ps2ai", "--flatten"]).flatten, true);
    assert.equal(parseArgs(["ai2ae", "--update"]).update, true);
    assert.throws(() => parseArgs(["ai2ae", "--single", "--split"]), (e) => e.code === "USAGE");
  });
});

describe("hub settings, tools and switch", () => {
  async function post(port, path, body) {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return res.json();
  }

  test("GET/POST /api/settings, POST /api/tool, switch after a transfer", async () => {
    const dir = tmp("creativelink-hubset-");
    const settingsFile = join(dir, "config.json");
    const activated = [];
    const seen = [];
    const hub = await startHub({
      port: 0,
      pollMs: 60_000,
      log: () => {},
      settingsFile,
      deps: {
        isRunning: async () => true,
        activate: async (app) => activated.push(app),
        transfer: async (opts) => {
          seen.push(opts);
          return { summary: "ok", created: 1, warnings: [], kind: "layers", from: opts.from, to: opts.to };
        },
        runTool: async (o) => ({ summary: `ran ${o.tool}`, warnings: [] }),
      },
    });
    try {
      const g = await (await fetch(`http://127.0.0.1:${hub.port}/api/settings`)).json();
      assert.equal(g.ok, true);
      assert.equal(g.settings.ae.groupMode, "merge");
      const p = await post(hub.port, "/api/settings", { settings: { switch: true, ae: { groupMode: "single" } } });
      assert.equal(p.settings.switch, true);
      assert.equal(JSON.parse(readFileSync(settingsFile, "utf8")).ae.groupMode, "single");

      const t = await post(hub.port, "/api/transfer", { from: "ai", to: "ae" });
      assert.equal(t.ok, true);
      assert.equal(seen[0].groupMode, "single");
      assert.equal(seen[0].switch, true);
      assert.deepEqual(activated, ["ae"]);
      await post(hub.port, "/api/transfer", { from: "ai", to: "ps", switch: false, groupMode: "merge" });
      assert.deepEqual(activated, ["ae"]);

      const tool = await post(hub.port, "/api/tool", { app: "ae", tool: "toggle" });
      assert.deepEqual(tool, { ok: true, summary: "ran toggle", warnings: [] });
    } finally {
      await hub.close();
      rmSync(dir, { recursive: true });
    }
  });
});

describe("target capability tables", () => {
  test("jsx/lib/common.jsx, figma/code.js and src/transfer.mjs agree", async () => {
    const { readFileSync } = await import("node:fs");
    const { TARGETS } = await import("../src/transfer.mjs");
    const table = (file) => {
      const src = readFileSync(new URL(file, import.meta.url), "utf8");
      const m = /var CREATIVELINK_TARGETS = (\{[\s\S]*?\n\});/.exec(src);
      assert.ok(m, `CREATIVELINK_TARGETS in ${file}`);
      const obj = Function(`return ${m[1].replace(/\/\/[^\n]*/g, "")}`)();
      return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, Object.keys(v).sort()]));
    };
    const fromTransfer = Object.fromEntries(Object.entries(TARGETS).map(([k, v]) => [k, [...v].sort()]));
    assert.deepEqual(table("../jsx/lib/common.jsx"), fromTransfer);
    assert.deepEqual(table("../figma/code.js"), fromTransfer);
  });
});
