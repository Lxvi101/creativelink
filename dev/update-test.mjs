// Updates (src/update.mjs), the onboarding's pure parts (src/setup.mjs) and the LaunchAgent (src/service.mjs).
// No network, no Adobe app: GitHub is a fake fetch, the install lives in a temp CREATIVELINK_HOME.
import "./test-env.mjs";
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, cpSync, writeFileSync, readFileSync, readlinkSync, existsSync, readdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { compareVersions } from "../src/update.mjs";
import { detectApps, enableAeScriptingInPrefs } from "../src/setup.mjs";
import { plistXml, LABEL } from "../src/service.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = (p) => mkdtempSync(join(tmpdir(), p));

function release(version, url = "https://example.test/creativelink.tar.gz") {
  return { tag_name: `v${version}`, html_url: "https://example.test/r", body: "notes", assets: [{ name: "creativelink.tar.gz", browser_download_url: url }] };
}

describe("versions", () => {
  test("compareVersions", () => {
    assert.equal(compareVersions("1.0.0", "1.0.1"), -1);
    assert.equal(compareVersions("v1.10.0", "1.9.9"), 1);
    assert.equal(compareVersions("2.0.0", "2.0.0"), 0);
    assert.equal(compareVersions("1.0.0-beta.1", "1.0.0-beta.2"), -1);
  });
});

describe("installed copy", () => {
  test("check, download, verify, swap current, prune, and the cached check", async () => {
    const home = tmp("cl-home-");
    // a fake installed 1.0.0 (only what update.mjs needs)
    const v1 = join(home, "versions", "1.0.0");
    for (const d of ["src", "bin"]) cpSync(join(ROOT, d), join(v1, d), { recursive: true });
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    writeFileSync(join(v1, "package.json"), JSON.stringify({ ...pkg, version: "1.0.0" }));
    symlinkSync(join("versions", "1.0.0"), join(home, "current"));
    mkdirSync(join(home, "versions", "0.9.0"), { recursive: true }); // an old one to prune
    // the 1.0.1 release tarball
    const stage = tmp("cl-stage-");
    for (const d of ["src", "bin"]) cpSync(join(ROOT, d), join(stage, d), { recursive: true });
    writeFileSync(join(stage, "package.json"), JSON.stringify({ ...pkg, version: "1.0.1" }));
    const tgz = join(tmp("cl-tgz-"), "creativelink.tar.gz");
    execFileSync("tar", ["-czf", tgz, "-C", stage, "."], { env: { ...process.env, COPYFILE_DISABLE: "1" } });

    process.env.CREATIVELINK_HOME = home;
    process.env.CREATIVELINK_SKIP_POST_UPDATE = "1";
    const mod = await import(pathToFileURL(join(v1, "src", "update.mjs")).href + "?installed");
    assert.equal(mod.installedHome(), home);
    let calls = 0;
    const fetchImpl = async (url) => {
      calls++;
      if (url.includes("api.github.com")) return new Response(JSON.stringify(release("1.0.1")), { status: 200 });
      return new Response(readFileSync(tgz), { status: 200 });
    };
    const info = await mod.checkForUpdate({ force: true, fetchImpl });
    assert.deepEqual([info.current, info.latest, info.available], ["1.0.0", "1.0.1", true]);
    const again = await mod.checkForUpdate({ fetchImpl });
    assert.equal(again.cached, true, "a second check within 6 hours uses the cache");
    assert.equal(calls, 1);
    const r = await mod.installUpdate(info.release, { fetchImpl });
    assert.deepEqual(r, { version: "1.0.1", previous: "1.0.0" });
    assert.equal(readlinkSync(join(home, "current")), join("versions", "1.0.1"));
    assert.deepEqual(readdirSync(join(home, "versions")).sort(), ["1.0.0", "1.0.1"], "keeps the new and the previous version");
    assert.ok(!existsSync(join(home, "update.lock")));
    // a damaged download is refused and nothing changes
    const bad = await mod.installUpdate({ version: "1.0.2", url: "x" }, { fetchImpl: async () => new Response(readFileSync(tgz), { status: 200 }) }).catch((e) => e);
    assert.match(bad.message, /version 1\.0\.1, expected 1\.0\.2/);
    assert.equal(readlinkSync(join(home, "current")), join("versions", "1.0.1"));
    delete process.env.CREATIVELINK_HOME;
    delete process.env.CREATIVELINK_SKIP_POST_UPDATE;
  });

  test("a checkout is never replaced", async () => {
    const { installUpdate, installedHome } = await import("../src/update.mjs");
    assert.equal(installedHome(), null);
    await assert.rejects(installUpdate({ version: "9.9.9", url: "x" }), (e) => e.code === "NOT_INSTALLED");
  });
});

describe("onboarding helpers", () => {
  test("detectApps picks the newest year of each app and Figma", () => {
    const apps = tmp("cl-apps-");
    for (const d of ["Adobe Illustrator 2026", "Adobe Illustrator 2027", "Adobe Photoshop 2027", "Adobe After Effects (Beta)", "Figma.app"]) mkdirSync(join(apps, d));
    const found = detectApps(apps);
    assert.equal(found.ai.name, "Adobe Illustrator 2027");
    assert.equal(found.ps.year, 2027);
    assert.equal(found.ae, undefined, "betas are ignored");
    assert.ok(found.figma);
  });

  test("After Effects scripting preference: set when off, added when missing", () => {
    const root = tmp("cl-aeprefs-");
    mkdirSync(join(root, "27.0"));
    mkdirSync(join(root, "26.0"));
    const a = join(root, "27.0", "Adobe After Effects 27.0 Prefs.txt");
    const b = join(root, "26.0", "Adobe After Effects 26.0 Prefs.txt");
    writeFileSync(a, '["Main Pref Section v2"]\r\t"Pref_SCRIPTING_FILE_NETWORK_SECURITY" = "0"\r\t"Other" = "1"\r', "latin1");
    writeFileSync(b, '["Main Pref Section v2"]\r\t"Other" = "1"\r', "latin1");
    assert.equal(enableAeScriptingInPrefs(root).length, 2);
    assert.match(readFileSync(a, "latin1"), /"Pref_SCRIPTING_FILE_NETWORK_SECURITY" = "1"\r\t"Other"/);
    assert.match(readFileSync(b, "latin1"), /\["Main Pref Section v2"\]\r\t"Pref_SCRIPTING_FILE_NETWORK_SECURITY" = "1"\r/);
    assert.equal(enableAeScriptingInPrefs(root).length, 0, "nothing to change the second time");
  });

  test("LaunchAgent plist", () => {
    const xml = plistXml(["/x/creativelink", "hub"]);
    assert.match(xml, new RegExp(`<string>${LABEL}</string>`));
    assert.match(xml, /<string>\/x\/creativelink<\/string><string>hub<\/string>/);
    assert.match(xml, /CREATIVELINK_SERVICE/);
    assert.match(xml, /<key>KeepAlive<\/key><true\/>/);
  });
});

describe("versions agree", () => {
  test("package.json, the panels and the Figma plugin carry the same version", () => {
    const v = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
    assert.equal(JSON.parse(readFileSync(join(ROOT, "panels", "uxp", "manifest.json"), "utf8")).version, v);
    const cep = readFileSync(join(ROOT, "panels", "cep", "CSXS", "manifest.xml"), "utf8");
    assert.match(cep, new RegExp(`ExtensionBundleVersion="${v}"`));
    assert.match(cep, new RegExp(`<Extension Id="creativelink.panel.main" Version="${v}" />`));
    assert.match(readFileSync(join(ROOT, "figma", "code.js"), "utf8"), new RegExp(`CREATIVELINK_VERSION = "${v}"`));
    assert.match(readFileSync(join(ROOT, "figma", "ui.html"), "utf8"), new RegExp(`var VERSION = "${v}"`));
  });
});
