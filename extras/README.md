# Extras

- [In-app panels](#in-app-panels): a CreativeLink panel inside After Effects, Illustrator and Photoshop
- [Hotkeys](#hotkeys): Raycast, Shortcuts.app and Keyboard Maestro

## In-app panels

CreativeLink can live in a panel inside the Adobe apps. The panel shows the hub's web panel in its in-app layout (`http://127.0.0.1:61813/?host=ae`, `ai` or `ps`):

- **A card per other app**, the default send target open first. Each card has this app's receive buttons, then its send buttons. For example, in After Effects the Illustrator card has *From Illustrator*: Pull selection, Rasterize (the selection as one image), Update selected, New comp, Guides, Swatches, Import file. *To Illustrator* has Push selection, Rasterize, New artboard and Guides. Only the transfers the pair supports are shown.
- **Merge / Split / Single** next to every button row that builds in After Effects.
- **Groups** (After Effects only): Precomp, Decomp, Toggle and Delete for the group layers that Split builds.
- **Options**: export scale (1–4×), switch to the target app after a transfer, Photoshop size (auto, physical, pixel).
- **Settings**: default targets for `creativelink send`, plus the After Effects options (scale art to comp width, collapse transformations, hidden fill/stroke placeholders, frames as precomps, footage folder).
- **Log**.

Options and settings are shared with the CLI and every other panel: they live in `~/.config/creativelink/config.json`. The panel follows the app's panel colour.

Open `http://127.0.0.1:61813/?host=ae` in a browser to try the layout without installing anything.

### After Effects and Illustrator (CEP)

```sh
panels/install.sh install
```

The script links `panels/cep` to `~/Library/Application Support/Adobe/CEP/extensions/creativelink.panel`. It also allows unsigned panels for the CEP version of each installed app with `defaults write com.adobe.CSXS.<n> PlayerDebugMode 1` (the 2027 apps use CEP 12). Restart the app, then choose **Window › Extensions › CreativeLink**.

When the hub isn't running, the panel says so and shows **Start CreativeLink**. That button runs `node bin/creativelink.mjs hub` in the background, with its log in `~/Library/Logs/creativelink-hub.log`. The node path comes from `install.sh`, or from the usual install locations (Homebrew, nvm, Volta, fnm). The hub keeps running after the panel or the app closes.

The hub counts as started by that app. On the first transfer, macOS may ask whether After Effects (or Illustrator) may control the other apps. Allow it.

| Command | What it does |
| --- | --- |
| `panels/install.sh status` | shows the link and the PlayerDebugMode values |
| `panels/install.sh uninstall` | removes the link and restores PlayerDebugMode to its value from before the first install |
| `panels/install.sh install --debug` | also turns on remote DevTools: `http://localhost:13880` (Ae), `13881` (Ai), `13882` (Ps) |

The panel menu (☰) has **Reload panel** and **Open in browser**.

**Windows (untested):** link or copy `panels\cep` to `%APPDATA%\Adobe\CEP\extensions\creativelink.panel`, then run `reg add HKCU\Software\Adobe\CSXS.12 /v PlayerDebugMode /t REG_SZ /d 1 /f`.

### Photoshop (UXP)

Photoshop 2027 still ships the CEP runtime, but it doesn't load third-party CEP panels. Even with the panel installed, there's no *Window › Extensions (legacy)* menu. Photoshop therefore gets a small UXP plugin (`panels/uxp`, manifest v5, one panel):

```sh
panels/install.sh install-uxp     # build panels/dist/creativelink-photoshop.ccx and install it with Adobe's plugin installer
panels/install.sh uninstall-uxp   # remove it
```

Photoshop picks it up without a restart: **Plugins › CreativeLink**. The panel shows the hub status and, for Illustrator, After Effects and Figma, **Push selection** and **Pull selection**. It also has a *Rasterize as one image* option and **Open full panel**, which opens `?host=ps` in your browser. Export scale, app switching and the After Effects build mode come from the shared settings.

UXP plugins can't start programs, so **Start CreativeLink** opens `panels/start-hub.command` in Terminal instead.

You can also load the plugin with Adobe's UXP Developer Tools (*Add Plugin* › `panels/uxp/manifest.json` › *Load*), or double-click the `.ccx` from `panels/install.sh package-uxp`.

Older Photoshop versions that still load CEP panels also get the CEP panel, under **Window › Extensions (legacy) › CreativeLink**.

## Hotkeys

Every hotkey runs one command. It reads from whichever app is in front when the key fires:

| Command | Sends to |
| --- | --- |
| `creativelink send --switch` | the app's default target (`~/.config/creativelink/config.json`, default `ai → ps`, `ps → ai`, `ae → ai`, `figma → ae`) |
| `creativelink send ae --switch` | After Effects |
| `creativelink send ai --switch` | Illustrator |
| `creativelink send ps --switch` | Photoshop |
| `creativelink send figma --switch` | Figma (the CreativeLink plugin must be open in that file) |

`--switch` brings the target forward afterwards. Drop it to stay where you are.

The first time, macOS asks whether the hotkey app may control Illustrator, Photoshop, After Effects and System Events. Allow it. Hotkey apps run with a short `PATH`, so use the full path from `which creativelink` (or `node /path/to/creativelink/bin/creativelink.mjs`) wherever a plain `creativelink` isn't found.

### Raycast

Copy the `raycast-creativelink-send*.sh` files from this folder into your Raycast script-commands folder (Raycast → Settings → Extensions → Script Commands → Add Directories), then give each one a hotkey. They show the result line (or the error) as a HUD.

### Shortcuts.app

1. New shortcut → add **Run Shell Script**.
2. Script: `/opt/homebrew/bin/node /path/to/creativelink/bin/creativelink.mjs send ae --switch` (or `$(which creativelink)`'s full path).
3. Shortcut details (ⓘ) → **Add Keyboard Shortcut**.

### Keyboard Maestro

New macro → trigger **Hot Key** → action **Execute Shell Script** with the same command. Set "Display results in a notification" to see the summary line.
