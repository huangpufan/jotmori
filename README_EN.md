[简体中文](README.md) | English

# Jotmori · 随手记

A quiet, native Markdown sticky note for Windows 11. Press `Ctrl+Alt+N`, type the thought you want to keep, then press it again to hide the window. Notes stay on your PC. The app works offline, with no cloud sync, accounts or telemetry. The interface supports English and Simplified Chinese.

![A Jotmori window showing a synthetic example note](artifacts/light.png)

## Download v0.2.0

[Download the Windows 11 x64 installer](https://github.com/huangpufan/jotmori/releases/download/v0.2.0/jotmori_0.2.0_x64-setup.exe) · **2,043,821 bytes** (2.04 MB)

SHA-256 `87372402c8394eb7b0d0d9b2456ebd5b3d873b5c4a9ec501911413da7c5d1029`

Windows may show an unknown publisher prompt for the unsigned installer. If WebView2 is missing, setup needs internet access to download the runtime. After setup, you can take notes offline.

The tagged release includes in-place Markdown editing, text and tag search, version diffs, deleted-sentence recovery, hot backups, and Markdown and ZIP export. On the Windows 11 release-candidate test machine, the idle private working set peaked at 23.46 MB hidden and 33.93 MB visible. Across 100 recalls of a hidden 1 KiB plain-text note, time to the first typed character was **69.70 ms at P95**. [Release notes](docs/release-notes.md) · [Windows measurements](docs/windows-acceptance.md)

## In development on main

- **Write in Markdown.** Live preview styles completed tasks, callouts and aligned table columns. Use Copy Markdown to take the source with you, type `/` on an empty line to insert a block, or evaluate an expression on the scratchpad. The development working tree matches the expected semantic HTML exactly on **672 of 680** CommonMark and GFM fixtures. [Parser results](src/editor/marked-fixes.md)
- **Move between ideas.** Jump to a heading with the outline or switch to a recent note. Follow `[[wikilinks]]` and backlinks, browse `#tags`, or filter for unfinished tasks.
- **Recover a passage.** Search for a phrase you remember to see when it disappeared between revisions. Copy the passage or restore a revision as a new note. Rolling automatic backups keep local recovery copies.
- **Adjust the page.** Choose a paper tint or open the note statistics popover. Enabled text has a WCAG AA contrast target of at least 4.5:1 across themes and tints. The native Windows 11 DWM border follows dark mode.

### Keyboard shortcuts (development build)

| Action | Shortcut |
| --- | --- |
| Show / hide from anywhere (configurable default) | `Ctrl+Alt+N` |
| New note / search notes | `Ctrl+N` / `Ctrl+P` |
| Open the command palette | `Ctrl+Shift+P` |
| Open outline / recent-note switcher | `Ctrl+Shift+O` / `Ctrl+Tab` |
| Find / replace in the note | `Ctrl+F` / `Ctrl+H` |
| Open the insert menu on an empty line | `/` |
| Open the shortcut sheet | `F1` |

[Architecture and data contracts](docs/architecture.md) · [Rich-editor benchmark](docs/feishu-class-benchmark.md) · [Cross-engine benchmark (markdown-bench)](https://github.com/huangpufan/markdown-bench) · [Release notes](docs/release-notes.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [MIT license](LICENSE)
