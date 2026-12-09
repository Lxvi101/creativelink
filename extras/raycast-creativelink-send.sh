#!/bin/zsh

# Required parameters:
# @raycast.schemaVersion 1
# @raycast.title Send (default target)
# @raycast.mode silent

# Optional parameters:
# @raycast.icon 🔁
# @raycast.packageName CreativeLink
# @raycast.description Send the selection from the frontmost app to its default target (see ~/.config/creativelink/config.json)

# Raycast runs scripts with a minimal PATH; add the usual Node locations.
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.volta/bin:$PATH"
[ -s "$HOME/.nvm/nvm.sh" ] && source "$HOME/.nvm/nvm.sh" >/dev/null

# Reads from the app that was frontmost when the hotkey fired. Raycast shows the last line.
out=$(creativelink send --switch 2>&1); rc=$?
line=$(printf '%s\n' "$out" | head -n 1)
warnings=$(printf '%s\n' "$out" | grep -c '^  warning:')
[ "$warnings" -gt 0 ] && line="$line ($warnings warning(s))"
echo "$line"
exit $rc
