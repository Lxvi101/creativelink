#!/bin/bash
# CreativeLink installer (macOS):
#   curl -fsSL https://raw.githubusercontent.com/Lxvi101/creativelink/main/install.sh | bash
#
# Installs the latest release into ~/.creativelink, puts `creativelink` on your PATH, and runs the onboarding
# (`creativelink setup`), which connects Illustrator, Photoshop, After Effects and Figma. Run it again to repair
# an install. Options (after `bash -s --`): --version <x.y.z>, --no-setup, --yes (no questions).
# Environment: CREATIVELINK_HOME (default ~/.creativelink), CREATIVELINK_TARBALL (install a local tarball).
set -euo pipefail

REPO="Lxvi101/creativelink"
CL_HOME="${CREATIVELINK_HOME:-$HOME/.creativelink}"
NODE_MIN=18
NODE_VERSION="22.12.0" # used only when no Node 18+ is installed
VERSION=""
SETUP=1
YES=0
while [ $# -gt 0 ]; do
  case "$1" in
    --version) VERSION="${2#v}"; shift ;;
    --no-setup) SETUP=0 ;;
    --yes|-y) YES=1 ;;
    *) echo "Unknown option $1" >&2; exit 2 ;;
  esac
  shift
done

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
say() { printf '  %s\n' "$*"; }
die() { printf '\033[31mcreativelink install: %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(uname -s)" = "Darwin" ] || die "CreativeLink needs macOS (Adobe's scripting bridge it uses is macOS-only for now)."
command -v curl >/dev/null || die "curl is missing."
command -v tar >/dev/null || die "tar is missing."

bold "Installing CreativeLink"

# ---- Node.js ----------------------------------------------------------------------------------------------
NODE=""
for cand in "$(command -v node 2>/dev/null || true)" /opt/homebrew/bin/node /usr/local/bin/node "$CL_HOME/node/bin/node"; do
  [ -n "$cand" ] && [ -x "$cand" ] || continue
  major=$("$cand" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
  if [ "$major" -ge "$NODE_MIN" ] 2>/dev/null; then NODE="$cand"; break; fi
done
if [ -z "$NODE" ]; then
  arch=$(uname -m); [ "$arch" = "x86_64" ] && arch="x64"
  say "Node.js $NODE_MIN+ not found; downloading Node $NODE_VERSION for CreativeLink only…"
  tmp=$(mktemp -d)
  curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-darwin-$arch.tar.gz" -o "$tmp/node.tgz" || die "Couldn't download Node.js."
  rm -rf "$CL_HOME/node" && mkdir -p "$CL_HOME/node"
  tar -xzf "$tmp/node.tgz" -C "$CL_HOME/node" --strip-components 1
  rm -rf "$tmp"
  NODE="$CL_HOME/node/bin/node"
fi
say "Node: $NODE ($("$NODE" -v))"

# ---- the release --------------------------------------------------------------------------------------------
mkdir -p "$CL_HOME/versions" "$CL_HOME/bin"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
if [ -n "${CREATIVELINK_TARBALL:-}" ]; then
  cp "$CREATIVELINK_TARBALL" "$tmp/app.tgz"
elif [ -n "$VERSION" ]; then
  curl -fsSL "https://github.com/$REPO/releases/download/v$VERSION/creativelink.tar.gz" -o "$tmp/app.tgz" || die "Couldn't download CreativeLink $VERSION."
else
  curl -fsSL "https://github.com/$REPO/releases/latest/download/creativelink.tar.gz" -o "$tmp/app.tgz" || die "Couldn't download the latest CreativeLink release."
fi
mkdir -p "$tmp/app"
tar -xzf "$tmp/app.tgz" -C "$tmp/app"
VERSION=$("$NODE" -p 'require(process.argv[1]).version' "$tmp/app/package.json") || die "The download is damaged."
rm -rf "$CL_HOME/versions/$VERSION"
mv "$tmp/app" "$CL_HOME/versions/$VERSION"
ln -sfn "versions/$VERSION" "$CL_HOME/current"
say "CreativeLink $VERSION in $CL_HOME"

# ---- the command ----------------------------------------------------------------------------------------------
cat > "$CL_HOME/bin/creativelink" <<EOF
#!/bin/sh
# CreativeLink launcher (written by install.sh). Runs whatever version "current" points at.
NODE="$NODE"
[ -x "\$NODE" ] || NODE=\$(command -v node)
exec "\$NODE" "$CL_HOME/current/bin/creativelink.mjs" "\$@"
EOF
chmod +x "$CL_HOME/bin/creativelink"

LINKED=""
for dir in /opt/homebrew/bin /usr/local/bin "$HOME/.local/bin"; do
  if [ -d "$dir" ] && [ -w "$dir" ]; then
    ln -sf "$CL_HOME/bin/creativelink" "$dir/creativelink" && LINKED="$dir" && break
  fi
done
if [ -z "$LINKED" ]; then
  mkdir -p "$HOME/.local/bin"
  ln -sf "$CL_HOME/bin/creativelink" "$HOME/.local/bin/creativelink"
  LINKED="$HOME/.local/bin"
fi
case ":$PATH:" in
  *":$LINKED:"*) ;;
  *)
    rc="$HOME/.zshrc"; [ -n "${BASH_VERSION:-}" ] && [ "${SHELL##*/}" = "bash" ] && rc="$HOME/.bash_profile"
    if ! grep -qs "CreativeLink" "$rc"; then
      printf '\n# CreativeLink\nexport PATH="%s:$PATH"\n' "$LINKED" >> "$rc"
      say "Added $LINKED to your PATH in $rc (open a new terminal window to use it)."
    fi
    ;;
esac
say "Command: $LINKED/creativelink"

# ---- onboarding ------------------------------------------------------------------------------------------------
if [ "$SETUP" = 1 ]; then
  echo
  args=(setup)
  [ "$YES" = 1 ] && args+=(--yes)
  # stdin is the script when piped from curl; give the onboarding the terminal for its questions
  if [ "$YES" = 0 ] && [ -r /dev/tty ]; then
    "$CL_HOME/bin/creativelink" "${args[@]}" < /dev/tty || true
  else
    "$CL_HOME/bin/creativelink" setup --yes || true
  fi
fi

echo
bold "CreativeLink $VERSION is installed."
say "Send the selection from the app in front:  creativelink send ae   (or ai, ps, figma)"
say "Panels: Window → Extensions → CreativeLink (Ae, Ai), Plugins → CreativeLink (Ps), Plugins → Development → CreativeLink (Figma)"
say "Updates install themselves; to check now: creativelink update"
