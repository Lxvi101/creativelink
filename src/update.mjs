// Updates from GitHub releases. An installed CreativeLink lives in ~/.creativelink:
//   versions/<version>/   one folder per installed release (the release tarball, extracted)
//   current -> versions/<version>
//   bin/creativelink      launcher (install.sh)
//   update.json           last check { checkedAt, latest, error }
// An update downloads the release tarball, extracts it next to the others, verifies it and swaps `current`
// atomically, then runs the new version's post-update step (`creativelink setup --after-update`) and prunes
// old versions. A git checkout (not under ~/.creativelink) is never replaced; it only reports updates.
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, renameSync, symlinkSync, readdirSync, realpathSync, readlinkSync, openSync, closeSync, unlinkSync, statSync } from "node:fs";
import { join, dirname, resolve, sep } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const PKG = JSON.parse(readFileSync(join(APP_ROOT, "package.json"), "utf8"));
export const VERSION = PKG.version;
export const REPO = (PKG.creativelink && PKG.creativelink.repo) || "Lxvi101/creativelink";
export const ASSET = "creativelink.tar.gz";
const CHECK_EVERY_MS = 6 * 3600_000;

export function homeDir() {
  return process.env.CREATIVELINK_HOME || join(homedir(), ".creativelink");
}

/** The installed home when this code runs from ~/.creativelink/versions/<v>, else null (a git checkout). */
export function installedHome(root = APP_ROOT) {
  const home = homeDir();
  try {
    const real = realpathSync(root);
    const versions = realpathSync(join(home, "versions"));
    return real.startsWith(versions + sep) ? home : null;
  } catch {
    return null;
  }
}

export function compareVersions(a, b) {
  const p = (v) => String(v).replace(/^v/, "").split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  const A = p(a), B = p(b);
  for (let i = 0; i < Math.max(A.length, B.length); i++) {
    const x = A[i] ?? 0, y = B[i] ?? 0;
    if (x === y) continue;
    if (typeof x === "number" && typeof y === "number") return x < y ? -1 : 1;
    return String(x) < String(y) ? -1 : 1;
  }
  return 0;
}

function stateFile() {
  const home = installedHome();
  return home ? join(home, "update.json") : join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "creativelink", "update.json");
}

export function readUpdateState() {
  try {
    return JSON.parse(readFileSync(stateFile(), "utf8"));
  } catch {
    return {};
  }
}

function writeUpdateState(s) {
  try {
    mkdirSync(dirname(stateFile()), { recursive: true });
    writeFileSync(stateFile(), JSON.stringify(s, null, 2) + "\n");
  } catch {}
}

/** The latest published release: { version, tag, url (tarball), notes, page }. */
export async function latestRelease({ fetchImpl = globalThis.fetch, repo = REPO } = {}) {
  const res = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "creativelink-updater" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`GitHub answered ${res.status} for the latest release`);
  const r = await res.json();
  const asset = (r.assets || []).find((a) => a.name === ASSET);
  if (!asset) throw new Error(`Release ${r.tag_name} has no ${ASSET}`);
  return { version: String(r.tag_name).replace(/^v/, ""), tag: r.tag_name, url: asset.browser_download_url, notes: r.body || "", page: r.html_url };
}

/** Check GitHub (at most every 6 hours unless forced). Returns { current, latest, available, release?, error? }. */
export async function checkForUpdate({ force = false, fetchImpl, now = Date.now() } = {}) {
  const state = readUpdateState();
  if (!force && state.checkedAt && now - state.checkedAt < CHECK_EVERY_MS && state.latest) {
    return { current: VERSION, latest: state.latest.version, available: compareVersions(state.latest.version, VERSION) > 0, release: state.latest, cached: true };
  }
  try {
    const release = await latestRelease({ fetchImpl });
    writeUpdateState({ checkedAt: now, latest: release });
    return { current: VERSION, latest: release.version, available: compareVersions(release.version, VERSION) > 0, release };
  } catch (e) {
    writeUpdateState({ ...state, checkedAt: now, error: e.message });
    return { current: VERSION, latest: null, available: false, error: e.message };
  }
}

function run(cmd, args, opts = {}) {
  return new Promise((resolveRun, reject) =>
    execFile(cmd, args, { timeout: 300_000, maxBuffer: 16 << 20, ...opts }, (err, stdout, stderr) =>
      err ? reject(new Error(`${cmd} ${args[0] || ""}: ${(stderr || err.message).trim()}`)) : resolveRun(stdout),
    ),
  );
}

function lock(home) {
  const file = join(home, "update.lock");
  try {
    const st = statSync(file);
    if (Date.now() - st.mtimeMs > 15 * 60_000) unlinkSync(file); // stale
  } catch {}
  try {
    closeSync(openSync(file, "wx"));
  } catch {
    const e = new Error("Another update is already running.");
    e.code = "BUSY";
    throw e;
  }
  return () => {
    try {
      unlinkSync(file);
    } catch {}
  };
}

/**
 * Download and switch to `release` ({ version, url }). Only for an installed CreativeLink.
 * @returns {Promise<{ version: string, previous: string }>}
 */
export async function installUpdate(release, { fetchImpl = globalThis.fetch, log = () => {} } = {}) {
  const home = installedHome();
  if (!home) {
    const e = new Error("This copy of CreativeLink isn't an installed one (it runs from a git checkout); update it with git pull.");
    e.code = "NOT_INSTALLED";
    throw e;
  }
  const unlock = lock(home);
  const versions = join(home, "versions");
  const target = join(versions, release.version);
  const partial = `${target}.partial`;
  try {
    if (!existsSync(join(target, "package.json"))) {
      log(`Downloading CreativeLink ${release.version}…`);
      const res = await fetchImpl(release.url, { headers: { "User-Agent": "creativelink-updater" }, signal: AbortSignal.timeout(300_000) });
      if (!res.ok) throw new Error(`Download failed (${res.status})`);
      const tgz = join(tmpdir(), `creativelink-${release.version}-${process.pid}.tar.gz`);
      writeFileSync(tgz, Buffer.from(await res.arrayBuffer()));
      rmSync(partial, { recursive: true, force: true });
      mkdirSync(partial, { recursive: true });
      await run("tar", ["-xzf", tgz, "-C", partial]);
      rmSync(tgz, { force: true });
      const pkg = JSON.parse(readFileSync(join(partial, "package.json"), "utf8"));
      if (pkg.version !== release.version) throw new Error(`The download is version ${pkg.version}, expected ${release.version}`);
      if (!existsSync(join(partial, "bin", "creativelink.mjs"))) throw new Error("The download is incomplete");
      rmSync(target, { recursive: true, force: true });
      renameSync(partial, target);
    }
    // swap `current` atomically: a new symlink renamed over the old one
    const current = join(home, "current");
    let previous = null;
    try {
      previous = readlinkSync(current).split(sep).pop();
    } catch {}
    const tmpLink = join(home, `current.${process.pid}`);
    rmSync(tmpLink, { force: true });
    symlinkSync(join("versions", release.version), tmpLink);
    renameSync(tmpLink, current);
    log(`Switched to ${release.version}.`);
    // the new version re-links its panels and plugin where needed (tests skip this: it touches the real apps)
    if (!process.env.CREATIVELINK_SKIP_POST_UPDATE) try {
      await run(process.execPath, [join(target, "bin", "creativelink.mjs"), "setup", "--after-update", "--yes"], { env: { ...process.env, CREATIVELINK_FROM_VERSION: previous || "" } });
    } catch (e) {
      log(`Post-update setup: ${e.message}`);
    }
    // keep the new and the previous version
    for (const v of readdirSync(versions)) {
      if (v === release.version || v === previous) continue;
      rmSync(join(versions, v), { recursive: true, force: true });
    }
    writeUpdateState({ ...readUpdateState(), installed: release.version, installedAt: Date.now() });
    return { version: release.version, previous };
  } finally {
    rmSync(partial, { recursive: true, force: true });
    unlock();
  }
}

/** Check and, for an installed CreativeLink with auto-update on, install. Never throws. */
export async function autoUpdate({ log = () => {}, force = false } = {}) {
  try {
    const info = await checkForUpdate({ force });
    if (!info.available) return { updated: false, ...info };
    if (!installedHome()) return { updated: false, ...info };
    const r = await installUpdate(info.release, { log });
    return { updated: true, ...info, ...r };
  } catch (e) {
    return { updated: false, error: e.message };
  }
}
