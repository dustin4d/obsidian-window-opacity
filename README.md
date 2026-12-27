# Window Opacity

An [Obsidian](https://obsidian.md) plugin that makes a vault's windows see-through on Windows, with adjustable frost and tint. The desktop shows through live, so animated wallpapers keep moving. Text stays solid.

It covers the main window, popped-out notes and the Settings window. Other vaults are not affected.

## Settings

Go to **Settings → Community plugins → Window Opacity**. Changes apply as you drag.

| Setting | Range | What it does |
| --- | --- | --- |
| Frost amount | 0–60 px | Blurs the desktop. 0 is perfectly clear. |
| Tint strength | 0–100% | How dark the glass is. 0 is untinted; 100 is solid. |
| Accent colour in tint | 0–50% | Mixes your accent colour into the tint. 0 is neutral. |

## Privacy: frost uses a live feed of your desktop

Windows' own blur has one fixed strength. To make it adjustable, the plugin captures the desktop window (your wallpaper, plus any icons on it), lines the picture up behind the interface and blurs it.

- Other windows are never in the feed.
- The feed is only displayed. It is never saved, and the plugin makes no network requests.
- It runs only while **Frost amount** is above 0 and a window is visible.
- To find the desktop window, the plugin runs one short PowerShell command that calls the Windows function `GetShellWindow`. It changes nothing.

## Requirements

- Windows. Developed and tested on Windows 11 only.
- Obsidian 1.15.1 or later.

## Known limits

- With frost at 0, other windows behind this one show through too. Above 0, only the desktop does.
- With frost on, the background updates at up to 30 frames per second.
- Some wallpaper apps pause while another window is maximized or focused, which makes the background look frozen.

## Manual installation

Copy `main.js`, `manifest.json` and `styles.css` into `<vault>/.obsidian/plugins/window-opacity/`, then turn the plugin on in **Settings → Community plugins**.

## License

[MIT](LICENSE)
