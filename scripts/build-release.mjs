#!/usr/bin/env node
// Builds the release files into dist/ (used by .github/workflows/release.yml, or locally):
//   creativelink.tar.gz            the app (what install.sh and `creativelink update` download)
//   creativelink-<version>.tar.gz  the same, versioned
//   creativelink-photoshop.ccx     the Photoshop panel plugin (installs with a double-click)
//   creativelink-figma-plugin.zip  the Figma plugin folder (import manifest.json in Figma)
//   install.sh                     the installer
import { readFileSync, mkdirSync, rmSync, copyFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, "dist");
const { version } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const APP = ["bin", "src", "jsx", "web", "figma", "panels", "docs", "extras", "package.json", "README.md", "SCHEMA.md", "LICENSE", "install.sh"];

rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });
const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: ROOT, stdio: "inherit", ...opts });

const tarball = join(DIST, "creativelink.tar.gz");
sh("tar", ["-czf", tarball, "--exclude", ".DS_Store", "--exclude", "panels/dist", "--exclude", "panels/cep/local.json", "--exclude", "panels/cep/.debug", ...APP], {
  env: { ...process.env, COPYFILE_DISABLE: "1" },
});
copyFileSync(tarball, join(DIST, `creativelink-${version}.tar.gz`));

sh("/bin/sh", [join(ROOT, "panels", "install.sh"), "package-uxp"], { env: { ...process.env, CREATIVELINK_DIST_DIR: DIST, CREATIVELINK_UXP_ROOT: "~/.creativelink/current" } });
if (!existsSync(join(DIST, "creativelink-photoshop.ccx"))) throw new Error("package-uxp made no .ccx");

sh("zip", ["-qr", join(DIST, "creativelink-figma-plugin.zip"), "figma", "-x", "*.DS_Store"]);
copyFileSync(join(ROOT, "install.sh"), join(DIST, "install.sh"));
console.log(`CreativeLink ${version}: release files in dist/`);
