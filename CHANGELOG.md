# Changelog

## 1.0.0

First public release.

- **Progress**: Claude's plan as named steps with a progress bar, elapsed time and an estimate of the time left, in the pane and the status bar; several bars at once, subagent bars nested under their session.
- **Pages**: diagrams (Mermaid), charts, tables and comparisons shown in the pane; a list box of pages with the place of the page in front ("3/5"); a new page waits while you are using the pane and is counted as unread ("● 2 new"); History of what the pane showed.
- **Questions**: a question without a page shows at the bottom of the pane whatever is in front; your answer goes back to Claude. A notification appears only when you are not looking at the pane.
- **Live activity** (optional): what each Claude Code session is doing (thinking, the running tool, waiting for permission, subagents, token counts) in the status bar and the pane.
- **Chats**: the pane follows the Claude Code chat in front; a chat can be taken out into its own view; two pages can be shown side by side.
- **Settings screen**, colors (including soft themes), a custom prompt, English and Japanese UI.
- **Safe by default**: pages run in a sandbox with network access blocked; connections to the extension prove a shared secret; "Disconnect" and uninstall remove only what Side Panel added to your Claude Code settings and data folder.
