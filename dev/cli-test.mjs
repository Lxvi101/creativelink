// CLI tests: argument handling, config defaults, and Figma transfers through a hub (stub engines, fake plugin).
// Run: node dev/cli-test.mjs   (Node 22+)
import "./test-env.mjs"; // hermetic settings (XDG_CONFIG_HOME in a temp dir)
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { startHub } from "../src/hub/server.mjs";
import { parseArgs, loadDefaultTargets } from "../bin/creativelink.mjs";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "creativelink.mjs");
const TEST_PORT = 61897;

function cli(args, env = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args], { env: { ...process.env, ...env }, timeout: 30_000 }, (err, stdout, stderr) =>
      resolve({ code: err ? err.code : 0, stdout, stderr }),
    );
  });
}

describe("arguments and config", () => {
  test("--help lists every command and exits 0", async () => {
    const r = await cli(["--help"]);
    assert.equal(r.code, 0);
    for (const s of ["send [to]", "ai2ps", "figma2ae", "hub", "status", "dump", "--what", "--merge", "--switch", "--json"]) {
      assert.ok(r.stdout.includes(s), s);
    }
  });

  test("parseArgs handles values, = form and rejects unknown flags", () => {
    assert.deepEqual(parseArgs(["ai2ae", "--what", "guides", "--scale=2", "--merge"]), {
      _: ["ai2ae"],
      what: "guides",
      scale: "2",
      merge: true,
    });
    assert.throws(() => parseArgs(["--frobnicate"]), (e) => e.code === "USAGE");
    assert.throws(() => parseArgs(["--what"]), (e) => e.code === "USAGE");
    assert.throws(() => parseArgs(["--pixel", "--physical"]), (e) => e.code === "USAGE");
  });

  test("usage errors exit 2, transfer errors exit 1 (and --json prints them)", async () => {
    assert.equal((await cli(["nope"])).code, 2);
    const same = await cli(["ps2ps"]);
    assert.equal(same.code, 1);
    assert.match(same.stderr, /Source and target are both Photoshop/);
    const r = await cli(["ae2ps", "--what", "swatches", "--json"]);
    assert.equal(r.code, 1);
    assert.deepEqual(JSON.parse(r.stdout), { ok: false, error: { code: "UNSUPPORTED", message: "After Effects can't send swatches." } });
  });

  test("default send targets: created on first use, overridable, validated", () => {
    const dir = mkdtempSync(join(tmpdir(), "creativelink-cfg-"));
    const file = join(dir, "creativelink", "config.json");
    assert.deepEqual(loadDefaultTargets(file), { ai: "ps", ps: "ai", ae: "ai", figma: "ae" });
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).targets, { ai: "ps", ps: "ai", ae: "ai", figma: "ae" });
    writeFileSync(file, JSON.stringify({ ai: "figma", ps: "ps", ae: "nonsense" }));
    assert.deepEqual(loadDefaultTargets(file), { ai: "figma", ps: "ai", ae: "ai", figma: "ae" });
    rmSync(dir, { recursive: true });
  });
});

describe("Figma transfers through the hub", () => {
  let hub, plugin;
  const calls = [];
  before(async () => {
    hub = await startHub({
      port: TEST_PORT,
      pollMs: 60_000,
      log: () => {},
      deps: {
        isRunning: async () => true,
        runScript: async (app, script, args) => {
          calls.push({ app, script, args });
          if (script === "ps-build.jsx") {
            const doc = JSON.parse(readFileSync(args.input, "utf8"));
            assert.ok(existsSync(doc.nodes[0].file));
            return { created: 1, warnings: ["font fallback"] };
          }
          throw Object.assign(new Error("unexpected " + script), { code: "SCRIPT_ERROR" });
        },
      },
    });
  });
  after(async () => {
    if (plugin) plugin.close();
    await hub.close();
  });

  test("without the plugin the CLI explains how to open it", async () => {
    const r = await cli(["figma2ps"], { CREATIVELINK_PORT: String(TEST_PORT), CREATIVELINK_PLUGIN_WAIT_MS: "400" });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Open the CreativeLink plugin in Figma \(Plugins → Development → CreativeLink\)/);
  });

  test("figma2ps prints the summary line and warnings", async () => {
    plugin = new WebSocket(`ws://127.0.0.1:${TEST_PORT}/ws`);
    await new Promise((r) => (plugin.onopen = r));
    plugin.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.type === "request" && m.op === "read") {
        plugin.send(
          JSON.stringify({
            type: "response",
            id: m.id,
            ok: true,
            result: {
              format: "creativelink/2",
              kind: "layers",
              artboard: { name: "Frame", width: 10, height: 10 },
              nodes: [{ kind: "image", name: "img", data: Buffer.from("png").toString("base64"), ext: "png" }],
            },
          }),
        );
      }
    };
    plugin.send(JSON.stringify({ type: "hello", app: "figma", name: "CLI test", version: "1.0.3" }));
    const r = await cli(["figma2ps"], { CREATIVELINK_PORT: String(TEST_PORT) });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^Figma -> Photoshop: 1 layer\(s\) \(0 shape, 0 text, 1 image, 0 group\) in \d+\.\ds\n$/);
    assert.equal(r.stderr, "  warning: font fallback\n");
    const build = calls.find((c) => c.script === "ps-build.jsx");
    assert.equal(build.args.mode, "pixel");

    const j = await cli(["figma2ps", "--physical", "--json"], { CREATIVELINK_PORT: String(TEST_PORT) });
    const out = JSON.parse(j.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.created, 1);
    assert.equal(calls.filter((c) => c.script === "ps-build.jsx").at(-1).args.mode, "physical");
  });

  test("dump figma prints the document", async () => {
    const r = await cli(["dump", "figma"], { CREATIVELINK_PORT: String(TEST_PORT) });
    assert.equal(r.code, 0, r.stderr);
    const doc = JSON.parse(r.stdout);
    assert.equal(doc.format, "creativelink/2");
    assert.ok(existsSync(doc.nodes[0].file));
    assert.match(r.stderr, /images \(if any\) are in /);
  });
});
