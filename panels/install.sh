#!/bin/sh
# CreativeLink in-app panels (macOS): install or remove the "CreativeLink" CEP panel for After Effects, Illustrator and
# Photoshop, and package the Photoshop UXP plugin.
#
#   panels/install.sh install [--debug]   link panels/cep into the CEP extensions folder and allow unsigned panels
#   panels/install.sh uninstall           remove the link and restore the previous PlayerDebugMode values
#   panels/install.sh status              show what is installed
#   panels/install.sh package-uxp         build panels/dist/creativelink-photoshop.ccx from panels/uxp
#   panels/install.sh install-uxp         build it and install it into Photoshop with Adobe's plugin installer
#   panels/install.sh uninstall-uxp       remove it again
#
# Unsigned CEP panels only load with PlayerDebugMode=1 in com.adobe.CSXS.<n>, where <n> is the CEP version of each
# installed app (all 2027 apps use 12). install remembers the previous values, and uninstall puts them back, so
# other unsigned panels you rely on keep working. --debug also writes a .debug file (remote DevTools on
# localhost:13880 Ae, 13881 Ai, 13882 Ps). Apps pick up a newly installed panel the next time they start.
#
# Test seams (dev/panels-test.mjs): CREATIVELINK_CEP_DIR, CREATIVELINK_STATE_DIR, CREATIVELINK_APPS_DIR, CREATIVELINK_CSXS_VERSIONS,
# CREATIVELINK_DEFAULTS (a stand-in for `defaults`), CREATIVELINK_NODE, CREATIVELINK_DIST_DIR, CREATIVELINK_UPIA.
set -eu

HERE=$(cd "$(dirname "$0")" && pwd -P)
# CREATIVELINK_ROOT: the app folder to point panels at (an installed copy passes ~/.creativelink/current, so
# links survive updates)
ROOT="${CREATIVELINK_ROOT:-$(dirname "$HERE")}"
EXT_ID="creativelink.panel"
SRC="$ROOT/panels/cep"
CEP_DIR="${CREATIVELINK_CEP_DIR:-$HOME/Library/Application Support/Adobe/CEP/extensions}"
STATE_DIR="${CREATIVELINK_STATE_DIR:-$HOME/Library/Application Support/CreativeLink}"
STATE="$STATE_DIR/cep-player-debug-mode.txt"
APPS_DIR="${CREATIVELINK_APPS_DIR:-/Applications}"
DEFAULTS="${CREATIVELINK_DEFAULTS:-defaults}"
LINK="$CEP_DIR/$EXT_ID"

say() { printf '%s\n' "$*"; }
die() { printf 'creativelink panels: %s\n' "$*" >&2; exit 1; }

# CEP major versions of the installed After Effects, Illustrator and Photoshop (one per line, unique).
csxs_versions() {
  if [ -n "${CREATIVELINK_CSXS_VERSIONS:-}" ]; then
    printf '%s\n' $CREATIVELINK_CSXS_VERSIONS
    return
  fi
  found=""
  for d in "$APPS_DIR"/Adobe\ After\ Effects* "$APPS_DIR"/Adobe\ Illustrator* "$APPS_DIR"/Adobe\ Photoshop*; do
    [ -d "$d" ] || continue
    plists=$(find "$d" -maxdepth 7 -path '*CEPHtmlEngine.app/Contents/Info.plist' 2>/dev/null || true)
    [ -n "$plists" ] || continue
    while IFS= read -r p; do
      v=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$p" 2>/dev/null || true)
      major=${v%%.*}
      case "$major" in ''|*[!0-9]*) ;; *) found="$found $major" ;; esac
    done <<EOF
$plists
EOF
  done
  [ -n "$found" ] || found="12"
  printf '%s\n' $found | sort -un
}

debug_mode() { "$DEFAULTS" read "com.adobe.CSXS.$1" PlayerDebugMode 2>/dev/null || true; }

find_node() {
  if [ -n "${CREATIVELINK_NODE:-}" ]; then printf '%s\n' "$CREATIVELINK_NODE"; return; fi
  command -v node 2>/dev/null || true
}

json_string() { printf '"%s"' "$(printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')"; }

install() {
  debug=0
  for a in "$@"; do
    case "$a" in
      --debug) debug=1 ;;
      *) die "unknown option $a" ;;
    esac
  done
  [ -f "$SRC/CSXS/manifest.xml" ] || die "missing $SRC/CSXS/manifest.xml"
  mkdir -p "$CEP_DIR"
  if [ -e "$LINK" ] && [ ! -L "$LINK" ]; then
    die "$LINK exists and isn't a link made by this script; remove it first"
  fi
  rm -f "$LINK"
  ln -s "$SRC" "$LINK"
  say "Linked $LINK -> $SRC"

  node=$(find_node)
  if [ -n "$node" ]; then
    printf '{ "node": %s }\n' "$(json_string "$node")" > "$SRC/local.json"
    say "The panel starts the hub with $node"
  else
    rm -f "$SRC/local.json"
    say "Node.js wasn't found on PATH; the panel will look in the usual places when you press Start CreativeLink."
  fi

  if [ "$debug" = 1 ]; then
    cat > "$SRC/.debug" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<ExtensionList>
  <Extension Id="creativelink.panel.main">
    <HostList>
      <Host Name="AEFT" Port="13880"/>
      <Host Name="ILST" Port="13881"/>
      <Host Name="PHXS" Port="13882"/>
      <Host Name="PHSP" Port="13882"/>
    </HostList>
  </Extension>
</ExtensionList>
EOF
    say "Remote DevTools: http://localhost:13880 (Ae), :13881 (Ai), :13882 (Ps)"
  else
    rm -f "$SRC/.debug"
  fi

  mkdir -p "$STATE_DIR"
  touch "$STATE"
  for n in $(csxs_versions); do
    prev=$(debug_mode "$n")
    # remember the value from before the first install only, so re-running install doesn't lose it
    if ! grep -q "^$n " "$STATE"; then
      printf '%s %s\n' "$n" "${prev:--}" >> "$STATE"
    fi
    if [ "$prev" != "1" ]; then
      "$DEFAULTS" write "com.adobe.CSXS.$n" PlayerDebugMode 1
      say "Enabled unsigned panels for CEP $n (com.adobe.CSXS.$n PlayerDebugMode = 1)"
    else
      say "Unsigned panels were already enabled for CEP $n"
    fi
  done
  say ""
  say "Restart After Effects, Illustrator or Photoshop, then open the panel:"
  say "  After Effects, Illustrator: Window > Extensions > CreativeLink"
  say "  Photoshop:                  Window > Extensions (legacy) > CreativeLink"
}

uninstall() {
  if [ -L "$LINK" ]; then
    rm -f "$LINK"
    say "Removed $LINK"
  elif [ -e "$LINK" ]; then
    say "Left $LINK alone: it isn't a link made by this script"
  else
    say "No panel installed at $LINK"
  fi
  rm -f "$SRC/local.json" "$SRC/.debug"
  if [ -f "$STATE" ]; then
    while read -r n prev; do
      [ -n "$n" ] || continue
      if [ "$prev" = "-" ]; then
        "$DEFAULTS" delete "com.adobe.CSXS.$n" PlayerDebugMode 2>/dev/null || true
        say "Restored CEP $n: PlayerDebugMode unset"
      else
        "$DEFAULTS" write "com.adobe.CSXS.$n" PlayerDebugMode "$prev"
        say "Restored CEP $n: PlayerDebugMode = $prev"
      fi
    done < "$STATE"
    rm -f "$STATE"
    rmdir "$STATE_DIR" 2>/dev/null || true
  fi
  say "Restart the apps to unload the panel."
}

status() {
  if [ -L "$LINK" ]; then say "Panel: $LINK -> $(readlink "$LINK")"
  elif [ -e "$LINK" ]; then say "Panel: $LINK (not a link)"
  else say "Panel: not installed"
  fi
  for n in $(csxs_versions); do
    v=$(debug_mode "$n")
    say "CEP $n PlayerDebugMode: ${v:-unset}"
  done
  [ -f "$SRC/local.json" ] && say "Panel settings: $(cat "$SRC/local.json")"
  [ -f "$STATE" ] && say "Saved values to restore: $(tr '\n' ' ' < "$STATE")"
  return 0
}

package_uxp() {
  [ -f "$HERE/uxp/manifest.json" ] || die "missing $HERE/uxp/manifest.json"
  dist="${CREATIVELINK_DIST_DIR:-$HERE/dist}"
  mkdir -p "$dist"
  dist=$(cd "$dist" && pwd -P)
  out="$dist/creativelink-photoshop.ccx"
  # an installed copy lives in Photoshop's plugin folder, so it gets told where this CreativeLink folder is
  stage=$(mktemp -d "${TMPDIR:-/tmp}/creativelink-uxp.XXXXXX")
  cp -R "$HERE/uxp/." "$stage/"
  # CREATIVELINK_UXP_ROOT: what the plugin should open (release builds: the installed copy, ~/.creativelink/current)
  printf '{ "root": %s }\n' "$(json_string "${CREATIVELINK_UXP_ROOT:-$ROOT}")" > "$stage/local.json"
  rm -f "$out"
  (cd "$stage" && zip -qrX "$out" . -x '.*' -x '*/.*')
  rm -rf "$stage"
  say "Built $out"
  say "Install it by double-clicking (Creative Cloud asks to confirm), or load panels/uxp/manifest.json in UXP Developer Tools."
}

UPIA="${CREATIVELINK_UPIA:-/Library/Application Support/Adobe/Adobe Desktop Common/RemoteComponents/UPI/UnifiedPluginInstallerAgent/UnifiedPluginInstallerAgent.app/Contents/MacOS/UnifiedPluginInstallerAgent}"

# Photoshop no longer loads third-party CEP panels in every version (2027 doesn't), so it gets the UXP plugin,
# installed with Adobe's own plugin installer (the same tool Creative Cloud uses for .ccx files).
install_uxp() {
  [ -x "$UPIA" ] || die "Adobe's plugin installer wasn't found (is Creative Cloud installed?). Load panels/uxp/manifest.json with UXP Developer Tools instead."
  package_uxp
  # the same plugin id can't be installed over itself while Photoshop has it loaded
  "$UPIA" --remove "CreativeLink" >/dev/null 2>&1 || true
  "$UPIA" --install "$dist/creativelink-photoshop.ccx"
  say "Photoshop: Plugins > CreativeLink (new Photoshop windows pick it up at once; otherwise restart Photoshop)."
}

uninstall_uxp() {
  [ -x "$UPIA" ] || die "Adobe's plugin installer wasn't found."
  "$UPIA" --remove "CreativeLink"
}

cmd="${1:-}"
[ $# -gt 0 ] && shift
case "$cmd" in
  install) install "$@" ;;
  uninstall) uninstall ;;
  status) status ;;
  package-uxp) package_uxp ;;
  install-uxp) install_uxp ;;
  uninstall-uxp) uninstall_uxp ;;
  *) say "Usage: panels/install.sh install [--debug] | uninstall | status | package-uxp | install-uxp | uninstall-uxp"; [ -z "$cmd" ] || exit 1 ;;
esac
