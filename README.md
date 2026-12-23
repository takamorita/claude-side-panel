**English** · [日本語](README.ja.md)

<p align="center"><img src="media/icon.png" width="128" alt="Side Panel icon"></p>

# Side Panel for Claude Code

See and talk to Claude Code as it works.

> Unofficial; not affiliated with or endorsed by Anthropic. Claude and Claude Code are trademarks of Anthropic, PBC.

![Demo: a simplified chat with Claude Code (left) and Side Panel (right). Claude reports progress, shows a page with a diagram and a chart, and asks a question in the pane; the answer you click goes back to Claude.](docs/images/en/demo.gif)

Side Panel adds a pane to VS Code that Claude Code uses on its own while it works. Claude starts every new session already knowing how to use it, so you do not need to ask. The interface is in Japanese when VS Code runs in Japanese, and in English otherwise.

**[Read the full guide](docs/guide.md)** — every feature with screenshots, settings, commands, troubleshooting and uninstalling.

## What it does

- **Pages**: diagrams (Mermaid), bar and line charts, tables and comparisons in the pane, whenever an answer is easier to see than to read. Links to project files open the matching lines.
- **Progress**: Claude's plan as named steps, with a progress bar (`40%  2/5`), elapsed time and an estimate of the time left, in the pane and the status bar.
- **Questions and messages**: Claude asks in the pane when you should choose while looking at a page; answer with a button, free text or by picking inside the page. While it works, you can send it a short message from the pane.
- **Live activity** (optional): what each session is doing right now (thinking, the running tool, waiting for permission, subagents, tokens) in the status bar.

## Get started

1. **Install** "Side Panel for Claude Code" from the Extensions view. If it is not there yet, download the `.vsix` from GitHub Releases and use "Extensions: Install from VSIX..." (to build it yourself, see the [guide](docs/guide.md#1-install)).
2. **Connect**: press "Connect" on the notification shown when VS Code starts, or click "Side Panel: Not connected" in the status bar (command "Side Panel: Connect to Claude Code"). This adds Side Panel to your Claude Code user settings; see [Privacy and security](#privacy-and-security).
3. **Start a new Claude Code session**: sessions that were already running do not see Side Panel. Then just ask Claude for work; it uses the pane by itself.

Optional: press "Start" in the "Progress" view (or run "Side Panel: Start Activity Display") to show what each Claude session is doing, grouped per session.

The pane opens by itself when Claude shows something new. You can also open it from the Side Panel button at the bottom left of the status bar, or from the icon on the Claude Code tab ("Open Side Panel Beside").

## Privacy and security

- **Local only**: Side Panel's parts talk to each other over `127.0.0.1`. It makes no other network connections and has no telemetry.
- **What it reads**: to follow the Claude Code chat in front (on by default, `claudeSidePanel.followActiveChat`), Side Panel reads the end of Claude Code's conversation transcript files (at most 256 KiB at a time) and keeps only the session titles in memory. Nothing is sent anywhere. With the activity display on, the hooks also pass the transcript path and the Claude Code process id to Side Panel.
- **What it keeps**: so you can look back, what the pane showed (pages, progress, questions and answers, your messages) is saved in VS Code's workspace storage on this computer. "Side Panel: Delete History" deletes it.
- **What it changes**: Connect registers the MCP server `side-panel` in your Claude Code user settings and adds `mcp__side-panel` to the allowed permissions in `~/.claude/settings.json`, so Claude can update the pane without asking each time. "Start Activity Display" asks first, then adds hooks to the same file. "Disconnect from Claude Code" undoes all of this; "Stop Activity Display" removes only the hooks.
- **No AI cost, sandboxed pages**: clicking, typing in pages and switching pages use no AI, and page input is never sent to Claude; only the answers and messages you send reach it. Pages run in a sandbox with network access blocked.

## Requirements

VS Code 1.100 or later, and Claude Code (the official [Claude Code extension](https://marketplace.visualstudio.com/items?itemName=anthropic.claude-code) or the `claude` command-line tool) working in a folder open in the same VS Code window (started from the Claude Code extension or from that window's integrated terminal; a `claude` started in another terminal app does not use Side Panel). Tested on Windows. Other platforms: see [Limitations](docs/guide.md#limitations-and-troubleshooting).

## More

- [Full guide](docs/guide.md)
- [Changelog](CHANGELOG.md)
- License: [MIT](LICENSE)
