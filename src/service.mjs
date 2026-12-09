// The background service: a per-user LaunchAgent that runs `creativelink hub` at login and keeps it running.
// The hub serves the in-app panels, the web panel and the Figma plugin, and installs updates in the
// background (it exits after an update; launchd starts the new version).
import { writeFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { installedHome } from "./update.mjs";

export const LABEL = "com.creativelink.hub";
const BIN = resolve(dirname(fileURLToPath(import.meta.url)), "..", "bin", "creativelink.mjs");

export function plistPath() {
  return join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
}

export function logDir() {
  return join(homedir(), "Library", "Logs", "CreativeLink");
}

/** How launchd should start CreativeLink: the installed launcher (follows updates), else node + this checkout. */
export function serviceCommand() {
  const home = installedHome();
  if (home && existsSync(join(home, "bin", "creativelink"))) return [join(home, "bin", "creativelink"), "hub"];
  return [process.execPath, BIN, "hub"];
}

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function plistXml(args = serviceCommand()) {
  const logs = logDir();
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>${args.map((a) => `<string>${esc(a)}</string>`).join("")}</array>
  <key>EnvironmentVariables</key>
  <dict><key>CREATIVELINK_SERVICE</key><string>1</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>${esc(join(logs, "hub.log"))}</string>
  <key>StandardErrorPath</key><string>${esc(join(logs, "hub.log"))}</string>
</dict>
</plist>
`;
}

function launchctl(args) {
  return new Promise((res) => execFile("launchctl", args, { timeout: 20_000 }, (err, stdout, stderr) => res({ ok: !err, out: `${stdout}${stderr}`.trim() })));
}

const domain = () => `gui/${process.getuid()}`;

export async function serviceStatus() {
  const installed = existsSync(plistPath());
  const r = await launchctl(["print", `${domain()}/${LABEL}`]);
  const pid = /pid = (\d+)/.exec(r.out);
  return { installed, loaded: r.ok, running: !!pid, pid: pid ? Number(pid[1]) : null, plist: plistPath(), log: join(logDir(), "hub.log") };
}

/** Write the LaunchAgent and (re)start it. */
export async function installService() {
  mkdirSync(dirname(plistPath()), { recursive: true });
  mkdirSync(logDir(), { recursive: true });
  writeFileSync(plistPath(), plistXml());
  await launchctl(["bootout", `${domain()}/${LABEL}`]);
  const r = await launchctl(["bootstrap", domain(), plistPath()]);
  if (!r.ok && !/already/i.test(r.out)) throw new Error(`launchctl bootstrap: ${r.out}`);
  await launchctl(["kickstart", "-k", `${domain()}/${LABEL}`]);
  return serviceStatus();
}

export async function restartService() {
  return launchctl(["kickstart", "-k", `${domain()}/${LABEL}`]);
}

export async function removeService() {
  await launchctl(["bootout", `${domain()}/${LABEL}`]);
  rmSync(plistPath(), { force: true });
}
