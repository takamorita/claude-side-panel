**English** · [日本語](guide.ja.md)

# Side Panel for Claude Code: guide

> Unofficial; not affiliated with or endorsed by Anthropic. Claude and Claude Code are trademarks of Anthropic, PBC.

Everything about Side Panel in detail. For a short overview, see the [README](../README.md).

Side Panel adds a pane to VS Code that Claude Code uses on its own while it works: it shows its plan and progress, draws diagrams and charts when a picture is clearer than text, and asks you questions there. You can send Claude a short message while it works, and follow what it is doing from the status bar.

The interface is in Japanese when VS Code runs in Japanese, and in English otherwise.

## Contents

- [What it does](#what-it-does)
- [Requirements](#requirements)
- [Getting started](#getting-started)
- [Using it](#using-it)
- [Customising Claude's behaviour](#customising-claudes-behaviour)
- [Settings](#settings)
- [Commands](#commands)
- [Privacy and security](#privacy-and-security)
- [Limitations and troubleshooting](#limitations-and-troubleshooting)
- [Uninstalling](#uninstalling)
- [Development](#development)
- [License](#license)

## What it does

- **Progress**: for any request that involves work, Claude shows its plan as named steps and updates a progress bar (`40%  2/5`) with elapsed and estimated remaining time. The status bar shows the same summary.
- **Pages**: Claude shows HTML pages in the pane — diagrams (Mermaid), bar and line charts, tables, comparisons — on its own when an answer is easier to see than to read. Links to project files open the matching lines in the editor.
- **Questions in the pane**: when you should choose while looking at a page, Claude asks there. You answer with buttons, free text, or by picking things inside the page itself.
- **Messages to Claude while it works**: type a short note in the pane; Claude reads it at its next update.
- **Live activity** (optional): what each Claude Code session is doing right now — thinking, the running tool and its elapsed time, waiting for your permission, subagents, token counts — in the status bar and the "Progress" view.
- **Input is kept**: checkboxes, choices and text you enter in a page come back after you close the tab or reload the window.
- **History**: "History" (the last entry of the page list) lists what the pane showed, also after it is gone: pages, progress, questions with their answers, and messages.

Claude starts every new session already knowing how to use the pane; you do not need to ask it.

## Requirements

- VS Code 1.100 or later.
- Claude Code, either the official [Claude Code extension for VS Code](https://marketplace.visualstudio.com/items?itemName=anthropic.claude-code) or the `claude` command-line tool. Side Panel uses the `claude` executable bundled with the official extension; otherwise it looks for `claude` on your `PATH` and in `~/.local/bin`. Node.js is not needed (Side Panel runs its helpers with VS Code's own runtime).
- Claude Code must be working in a folder that is open in the same VS Code window, and must have been started from the Claude Code extension or from that window's integrated terminal. A `claude` started in another terminal app gets no tools and sends nothing. Side Panel shows a session in the window whose workspace contains the session's project folder.

Side Panel has been tested on Windows. See [Limitations](#limitations-and-troubleshooting) for other platforms.

## Getting started

### 1. Install

Install "Side Panel for Claude Code" from the Extensions view. If it is not listed yet, download the `.vsix` from the GitHub Releases page, or build it: run `npm install` and `npm run package` in this repository, then use "Extensions: Install from VSIX..." with the resulting `.vsix` file.

### 2. Connect

Side Panel needs to be registered with Claude Code once. You can connect in any of these ways:

- the notification shown when VS Code starts ("Connect"),
- "Side Panel: Not connected" on the left of the status bar,
- the "Connect to Claude Code" button in the pane,
- the command "Side Panel: Connect to Claude Code".

Connecting changes exactly two things in your Claude Code user configuration:

| File | Change |
| --- | --- |
| `~/.claude.json` | Registers the MCP server `side-panel` in user scope. Side Panel runs `claude mcp add-json --scope user` for this; it does not edit the file itself. |
| `~/.claude/settings.json` | Adds the rule `mcp__side-panel` to `permissions.allow`, so Claude can update the pane without asking you for permission every time. |

If `CLAUDE_CONFIG_DIR` is set, the files in that folder are used instead. Other entries in these files are left as they are. The command "Side Panel: Disconnect from Claude Code" undoes both changes (and removes the activity hooks, if any).

If you choose "Don't ask again" on the startup notification, Side Panel stops offering to connect; you can still connect with the command.

### 3. Start a new Claude Code session

Claude Code loads MCP servers when a session starts, so sessions that were already running do not see Side Panel. Start a new session after connecting.

### 4. Optional: start the activity display

Press "Start" in the "Progress" view (or run "Side Panel: Start Activity Display"). After you confirm, Side Panel adds hooks to `~/.claude/settings.json`. They run a small script that reports tool use (the tool name and a short description), when you send a prompt and when Claude finishes (not the text), session start and end, permission and idle notifications, compaction and subagents to Side Panel. Your other hooks are not touched.

What this gives you:

- Claude's current activity in the status bar and in the "Progress" view, one group per Claude session.

Token counts are read from Claude Code's own conversation transcript file on your computer. Nothing is sent to Claude. "Side Panel: Stop Activity Display" removes the hooks again. (Earlier versions also had a "Log" tab with edited files, commands and to-dos. It was removed, and its saved file is deleted when Side Panel starts.)

### Where the pane opens

- **Status bar button**: a Side Panel button is always shown at the bottom left. Clicking it opens the whole pane (progress and all pages) as an editor tab. While Claude works it shows the progress; when there is a question it changes to "Question from Claude".
- **Claude Code tab**: when a Claude Code tab is active, an icon appears in its editor title bar ("Open Side Panel Beside"). It opens Side Panel next to the chat.
- **Automatic opening**: when Claude shows a new task, page or question, Side Panel opens by itself as a tab beside the current editor, without moving the focus. Turn this off with `claudeSidePanel.autoReveal`. While the pane is already open, it is not opened again (a new question brings it to the front).

## Using it

### Progress

![Progress view](images/en/progress.png)

The "Progress" view shows each task's title, its steps with the current one highlighted, the percentage, elapsed time and an estimate of the time left. Several progress bars can appear at once when Claude runs separate jobs in parallel. Finished work is marked "Done", "Failed" or "Stopped" in the pane and in the status bar until you look at it.

Claude is told to show its plan for every request that makes it use tools, even a single step, to update it as each step completes, and to close it when the work fails or stops early too. Subagents and forks report too, but only under an id: the main agent gives each subagent a unique id (it starts with `sub-`, such as `sub-tests`) in its prompt and tells it to use that id on every progress call, so it gets its own bar and never replaces the main one. A subagent without an id from its parent is told not to use the progress tools. For trivial subagents the main agent may skip the id, since the "Progress" view already lists each running subagent.

### Pages

![A page with a diagram](images/en/page.png)

Each page Claude shows is an entry of the page list at the top of the pane, which shows the page in front and its place ("3/5"). "Progress" has a button of its own. Claude replaces a page when it refines the same topic, so a page can update while you watch.

- **Diagrams and charts**: Mermaid diagrams and bar/line charts are built in and follow your VS Code theme.
- **File links**: clicking a file name in a page opens that file at the given lines. Only files inside the workspace can be opened. Web links ask for confirmation before opening in your browser.
- **Update marks**: when something you are not looking at changes, a dot appears before its name, and unread pages are counted beside the page list ("● 2 new"; press it to read them in turn). A new page comes to the front only when the pane is not being used (no recent pointer movement, click, wheel or key); otherwise it waits there as unread. While the pane's tab is hidden behind other tabs and some tab has an update, a dot also appears before the tab title ("● <chat name>").
- **Tab title and icon**: the tab is titled with the name of the Claude Code chat tab last in front, or of the chat picked at the top of the pane, so VS Code's window title still names the chat while the pane has the focus. Without such a chat it is "Side Panel". The Side Panel icon on the tab, tells it apart from other tabs. To change the icon, run **Side Panel: Choose Tab Icon** (or use the settings button ⚙ in the pane) and pick a built-in icon or an image file of your own; the icon is also used on page tabs opened in their own editor.
- **Open a page in its own editor**: the arrow on each page in the list opens just that page in its own editor tab; it keeps updating when Claude changes the page. You can also drag the page (the list box itself, or its row) out of the pane and drop it outside the pane where nothing else takes the drop (for example on a text editor): the page then opens in the editor group beside the pane. While you drag, a label follows the pointer and a hint at the bottom of the pane says what a drop does (VS Code itself shows no split marks for a drag that starts in the pane). The same goes for dragging a chat button out: it opens a Side Panel of that chat alone beside the pane.
- **Show two tabs side by side**: drag a page (the list box itself or a row), or "Progress", to the left, right, top or bottom edge of the pane to show it in a second area beside the others, for example the progress beside a page. The entry stays where it was with a mark (◧ ◨ ⬒ ⬓) for its side. Drag the line between the areas to resize. To put it back, click the entry, click "Put back" on the second area, or drag its title bar to the top bar or the middle. Each chat (and "All") keeps its own tab in front and its own docked tab: switching chats shows the other chat's, and a chat dragged out into a Side Panel of its own takes them along. The dock ends when its tab goes away. All this is kept after a reload.
- **Chat state at a glance**: in Progress, the line under each chat is green while it waits for you, a moving rainbow while it works (still if your system asks for reduced motion), yellow when it asks a question or waits for permission, and dashed once it has ended. An ended chat has a × on its header to remove it from the list; its pages stay.
- **Colors**: the pane and its pages follow your VS Code color theme. To keep them light or dark whatever the VS Code theme, set `claudeSidePanel.theme` to `light` or `dark`. `paper` (warm off-white), `gray` and `green` are softer light themes, used whether VS Code is light or dark. Pages that set their own background colors keep them. High contrast themes are always kept.
- **"…" menu**: from a page's "…" in the list ("Open in browser, save and more"), or the "…" at the top right of a single-page editor, you can choose "Open in browser", "Save as HTML file" or "Open source as text".
- **Your own files**: to view a local HTML file or image the same way, use the command "Side Panel: Show File (HTML, Image)" or the same entry on the Explorer's right-click menu.
- **History**: "History" (the last entry of the page list) lists what the pane has shown in this workspace, grouped by chat (the chat shown in the pane first, then the newest): pages, progress (fold a row open for its steps), questions with their answers, and the messages you sent. It keeps what is no longer in the pane, so closing a page or a chat loses nothing from the list. Press "Open" on a page to see that version in an editor; earlier versions of a page are kept too (the latest 10 of each). The history button at the top right of the Side Panel tab or a page tab, or the command "Side Panel: Open Past Page", picks a page from the same history. "Side Panel: Delete History" deletes it all; what the pane shows stays. It holds up to 500 entries and 50 MB of pages per workspace, on this computer only.
- **Working with the history**: narrow the list with "All / Progress / Other". "File" on a page shows its saved file in its folder, and the link at the bottom opens the record file (history.json). "Delete" (press twice) removes an entry that is over: not on screen, or progress that has finished.
- **Settings**: press ⚙ at the top right of the pane. Colors, the tab icon, the behavior settings, and a custom prompt: your instructions to Claude about using Side Panel, saved to `~/.claude/side-panel-instructions.md` and used from the next Claude Code session. Colors include three soft light themes (Paper, Soft gray, Soft green) for those who find white tiring.

What is shown comes back after you reload the window.

### Answering questions

![A question below a page](images/en/question.png)

When Claude asks in the pane, the question appears below the page it refers to, or, when it refers to no page, at the bottom of the pane whatever is in front. You can also get there from "Question from Claude" in the status bar or from the notification ("Answer").

- Press one of the choices, or type in "Other answer or comment" and press "Send".
- Some pages let you answer inside the page, for example by selecting rows or entering values. What you pick is shown under the page as "Answer from the page (press Send to give it to Claude)". Nothing reaches Claude until you press "Send" or a choice outside the page.
- "Close without answering" dismisses the question.

If you take a long time, the answer still arrives: Claude gets it with the result of its next pane update. Claude is told not to ask the same question again in the meantime, and to say in the chat that a question is waiting in the pane. If Claude has already ended its turn, answer in the pane and then send any message in the chat so that it continues.

### Messaging Claude while it works

While a task is running, a field "💬 Message Claude — <folder> / <task title>" appears at the top of that session's group in the "Progress" view, so you can see which Claude it goes to. Type a short note and press "Send". It shows "○ Delivered at the next update" until Claude next updates the pane, then "✓ Delivered". Claude treats it like a message in the chat, and the message arrives with a reminder to acknowledge it in its reply. Text you have not sent stays after the work ends.

### Following the chat in front

If your Claude Code chats are open as editor tabs and you switch between them, the pane shows only what belongs to the chat in front: its progress (expanded), pages and questions. Looking at a file or at Side Panel itself keeps the last chat.

The top of the pane has one button per Claude Code chat open in an editor tab (the chat in front in bold), then "All". The buttons appear only when they offer a choice: two chats or more, or one chat when "All" also shows a Claude that is still running elsewhere (a Claude in a terminal, or a chat whose tab was closed while its Claude still runs), or when another chat has something you have not seen. What an ended chat left behind does not keep them; its pages stay in the history. When the chat in front is not identified, they appear only when the content comes from more than one running Claude. They hide again a few seconds after nothing more is left to choose (at once when you open, close or drag out a chat). Pick a chat to show only its content, or "All" to show every chat; whether a single chat or "All" is shown is remembered. A chat picked that is not the one in front is shown until another chat comes to the front, and the pane then follows that chat again. A chat that cannot be identified (see below) has a disabled button. A dot on a chat means that chat has a question, an update, a permission prompt or text you have not sent; a dot on "All" means another chat has a question, an update, a permission prompt or text you have not sent. It lights for any progress change in other chats. Nothing is lost by switching: typed text and page input stay. To work with several chats side by side, drag a chat's button out of the pane and drop it beside the pane (or anywhere outside the pane): the chat then gets a Side Panel of its own, titled with its name, showing only that chat, and the pane leaves that chat out (also under "All"). Closing that tab gives the chat back to the pane. When the chat in front has a tab of its own and one chat is left in the pane, the pane's tab is named after that chat. A notification for that chat opens its own tab. "Answer" on a notification shows the question even if it belongs to another chat.

Side Panel finds the chat by comparing the tab's name with the session titles. When that is not certain (a chat without a title yet, two chats with the same title or the same first 24 characters), it shows everything. A chat in the Claude Code side bar, or in a terminal, is not followed. This depends on how Claude Code names its tabs and stores titles, which is not documented and may change; turn `claudeSidePanel.followActiveChat` off to always show everything.

After `/clear` or `/resume`, start the [activity display](#4-optional-start-the-activity-display) so Side Panel learns the new session id. Without it, such a session may be left out until you press "All". What a Claude Code process showed before `/clear` moves to the new chat.

### Activity

After you start the activity display (see [Getting started](#4-optional-start-the-activity-display)):

- **Status bar**: a "Claude activity" item shows the state of the first session that is working (or the first session) — Thinking, a running tool such as `Bash: npm test` with elapsed time, Waiting for permission, Compacting, or Waiting for you. Its tooltip lists the running subagents (up to three, as "type: description") and token counts.
- **"Progress" view**: one collapsible group per Claude session (up to five), in a fixed order (newest session first; the order never changes because of activity). The header shows the folder name, the main task title, working or idle, and the elapsed time. A group is open while its session is working or has a question or unsent text, and collapsed when idle; your own open and close is remembered while the pane stays open and after a reload. Inside a group, in this order: the message box for that Claude, its own progress bars and what it is doing now, and its subagents (the automatic rows below, plus the progress bars whose id starts with `sub-`, which Claude gives to subagents). When several Claude sessions run in the same folder, Side Panel cannot tell which activity belongs to which, so their activity may appear as a separate group; the message box always belongs to the Claude whose progress it is shown with. The activity shows "Conversation … tokens" (how much Claude is reading as of its last response) and the chat's total input and output tokens. The input total includes the earlier conversation re-read from the cache on every response, so it grows quickly. Sessions that have been waiting for input for 30 minutes or more are hidden.
- **Subagent rows** (in the "Progress" view, under the session): one row per running subagent with its type (for example `Explore`), what it was asked to do (the short `description` of the Agent call), the tool it runs now with its elapsed time, and how long it has run. A subagent that has finished stays for up to 60 seconds (the last three) as "done" with its total time, then disappears; at most eight rows are shown, then "+N more". This comes from the Claude Code hooks alone, and nothing is asked of Claude. Only the type, the short description and the tool name with a short input are used; prompts, replies and transcripts of subagents are never read or stored. Notes: Claude Code does not tell a subagent's start which request created it, so the description is matched best-effort by type and order. Parallel subagents of the same type can be labelled with each other's description. Forked subagents may not report a start; they then appear only once they use a tool, without a description, or not at all. A running subagent that reports nothing for 30 minutes while no tool is running (3 hours while one is) is removed from the list. To hide the subagent rows, the progress bars whose id starts with `sub-`, the subagent count in the status bar and the subagent lines in its tooltip, turn off `claudeSidePanel.showSubagents`; events are still recorded, so turning it on again shows the current state. While it is off, a session whose main agent has been idle for 30 minutes can disappear from the status bar, because background subagents no longer keep it visible.

### Input you enter in pages

Checkboxes, radio buttons, selections and text you enter in a page are restored when you close and reopen the tab or pane, and after a reload. An answer chosen in a page but not yet sent is kept too.

- Saved only on this computer, in VS Code's workspace storage, and never sent to Claude.
- Password fields are not saved.
- If Claude replaces the page with different content, the old input is not restored.

### Notifications

When work finishes or a question arrives while you are not looking at Side Panel, a notification appears. Turn it off with `claudeSidePanel.notify`.

## Customising Claude's behaviour

Built-in instructions tell Claude when to show progress, pages and questions. To change them, choose "Edit Instructions to Claude" from the "…" at the top right of the pane (command "Side Panel: Edit Instructions to Claude"). This opens `~/.claude/side-panel-instructions.md` (in `CLAUDE_CONFIG_DIR` if set). The first time, the file is created with a short explanation and the built-in instructions, both inside comments.

- Text you write is added after the built-in instructions and takes precedence over them. For example:
  ```
  - Keep page headings short
  - Do not draw diagrams unless I ask
  ```
- To replace the built-in instructions entirely, make `[replace]` the first line outside comments, followed by your own instructions.
- `<!-- -->` comments are not passed to Claude. An empty file means the built-in instructions are used.
- Changes take effect from the next new Claude Code session.
- The file is yours: it is kept when you uninstall Side Panel.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `claudeSidePanel.autoReveal` | `true` | Open the pane when Claude shows a new task, page or question. The focus does not move. |
| `claudeSidePanel.notify` | `true` | Show a notification when work finishes or Claude asks a question while you are not looking. |
| `claudeSidePanel.showSubagents` | `true` | Show subagents: the per-subagent rows and the `sub-` progress bars in the "Progress" view, the subagent count in the status bar text and the subagent lines in the status bar tooltip. Turning it off only hides them (it takes effect at once); Claude's activity keeps being recorded, so turning it on again shows the current state. |
| `claudeSidePanel.followActiveChat` | `true` | Show only what belongs to the Claude Code chat tab in front (see [Following the chat in front](#following-the-chat-in-front)). |
| `claudeSidePanel.theme` | `auto` | Colors of the pane and its pages: `auto` follows the VS Code color theme, `light` or `dark` keeps them light or dark whatever the VS Code theme, and `paper`, `gray` and `green` are softer light themes used whether VS Code is light or dark (high contrast themes are always kept). Pages that set their own background colors keep them. |
| `claudeSidePanel.tabIcon` | (empty) | Icon on the Side Panel editor tabs: empty for the default, a built-in icon such as `builtin:spark`, or the absolute path of an image file (SVG, PNG, JPEG, GIF, WebP). Easiest to set with **Side Panel: Choose Tab Icon**. |

## Commands

All commands are in the Command Palette under "Side Panel".

| Command | What it does |
| --- | --- |
| Connect to Claude Code | Registers Side Panel with Claude Code (see [Connect](#2-connect)). |
| Disconnect from Claude Code | Undoes the registration, the permission rule and the activity hooks. |
| Show Pane | Opens the pane (progress and all pages) in an editor tab, or brings it to the front if it is already open. |
| Open Side Panel Beside | Opens the pane beside the current editor (the icon on the Claude Code tab). |
| Open Past Page | Picks a page from the history and opens it in an editor. |
| Delete History | Deletes this workspace's history. What the pane shows stays. |
| Show File (HTML, Image) | Shows a local HTML, SVG or image file as a page. |
| Open in Browser, Save and More | The "…" menu of the page in the active editor. |
| Start Activity Display | Adds the hooks for the activity display, after asking. |
| Stop Activity Display | Removes those hooks. |
| Edit Instructions to Claude | Opens your instructions file. |

## Privacy and security

- **Everything stays on your computer.** Side Panel's MCP server, hook script and extension talk to each other over `127.0.0.1`, using a random token per VS Code window. Side Panel makes no other network connections and has no telemetry.
- **Transcripts.** To follow the chat in front (`claudeSidePanel.followActiveChat`, on by default), Side Panel reads the end of Claude Code's transcript files (at most 256 KiB at a time) and keeps only the session titles in memory. Nothing is sent anywhere. The activity hooks also pass the transcript path and the Claude Code process id. Session ids and process ids are saved in VS Code's workspace storage.
- **No AI cost for the pane.** Side Panel itself uses no AI. Clicking, typing in pages and switching pages cost nothing; only what Claude does (calling the pane's tools, reading your answers and messages) is part of your normal Claude Code usage.
- **Pages are sandboxed.** HTML from Claude runs in a sandboxed frame. Scripts can run, but network access is blocked by a content security policy, and WebRTC and nested frames are disabled. A page can only do two things outside itself, and only right after you click: fill in an answer to a pending question (which still needs your "Send"), and open a link (workspace files only; web links after confirmation). No sandbox can be guaranteed against every combination of browser features, so do not put secrets on a page together with untrusted content.
- **What Side Panel writes to Claude Code's configuration, and when:**
  - on Connect: the MCP server registration and the `mcp__side-panel` permission rule (see [Connect](#2-connect));
  - on Start Activity Display, after you confirm: hooks in `~/.claude/settings.json`;
  - when you open Edit Instructions to Claude: `~/.claude/side-panel-instructions.md`.

  Changes to `settings.json` are written so that an interruption cannot leave the file half-written.
- **Other files**: Side Panel keeps its server, hook script and connection details in `~/.claude-side-panel`. Displayed pages, history and page input are stored in VS Code's workspace storage.
- **Page input is never sent to Claude.** Only an answer you send with "Send" or a choice reaches Claude.

## Limitations and troubleshooting

**The pane says "Not connected", or Claude does not use the pane.**
Connect (see [Getting started](#2-connect)), then start a *new* Claude Code session (in the Claude Code extension or in VS Code's integrated terminal, not in another terminal app); sessions started before connecting do not have the tools. Make sure Claude Code is working in a folder that is open in this VS Code window. If connecting fails with "Claude Code was not found", install the Claude Code extension or make the `claude` command available on your `PATH`.

**Usage limits are not shown.**
The 5-hour and 7-day usage limits are not available to extensions from Claude Code in VS Code. Use Claude Code's `/usage`.

**"Waiting for permission" does not appear.**
It relies on the notification Claude Code sends to hooks when it shows a permission prompt. This has been checked with a simulated notification but not yet with a real prompt.

**The activity display stays empty.**
Press "Start" in the "Progress" view, then start a new Claude Code session.

**Pages cannot load images or scripts from the web.**
This is intended: network access in pages is blocked. Claude is told to embed everything.

**Using VS Code and VS Code Insiders together.**
Both share the same registration, hooks and `~/.claude-side-panel`. Whichever set them up first keeps running Side Panel's helpers with its own VS Code for as long as that VS Code stays installed; the other one uses them as they are. Keep Side Panel at the same version in both; after an update, reload windows that are still open.

**Platforms.**
Side Panel is tested on Windows. The automated tests have also passed on Linux (WSL), but macOS and Remote SSH have not been tested. On Windows, the activity display cannot be started if the path of your home folder (or `CLAUDE_SIDE_PANEL_HOME`) contains `$`, `` ` ``, a double quote or two or more `%` signs, or is a network path.

## Uninstalling

Before uninstalling, run "Side Panel: Disconnect from Claude Code". Side Panel also tries to undo its changes the next time VS Code starts after you uninstall it:

- the activity hooks and the `mcp__side-panel` permission rule are removed from `~/.claude/settings.json`;
- the MCP server registration is removed (this needs Claude Code to still be installed);
- `~/.claude-side-panel` is deleted, if all the steps above succeeded.

Cleanup is skipped while another VS Code (for example Insiders) is still running Side Panel or still has it installed. Portable installs and installs with a custom `--extensions-dir` are not detected. Your instructions file `~/.claude/side-panel-instructions.md` is kept.

## Development

| Command | Purpose |
| --- | --- |
| F5 | Launch VS Code with the extension loaded |
| `npm test` | Type check, build and run the tests |
| `node tools/preview.mjs <output dir>` | Render the pane in Chrome or Edge, save images, and check network blocking and interactions |
| `node tools/screenshots.mjs [output dir]` | Regenerate the screenshots in this guide (default `docs/images`) |
| `node tools/demo-gif.mjs [output dir] [--frames <dir>]` | Regenerate the animated demo at the top of the README (`demo.gif`); `--frames` also saves each frame as PNG |
| `npm run package` | Build a `.vsix` |

The UI is `media/pane.html`; the MCP tools and the built-in instructions are in `src/server/tools.ts`. See [CHANGELOG.md](../CHANGELOG.md) for changes.

## License

[MIT](../LICENSE). Licenses of bundled libraries are in `dist/THIRD_PARTY_NOTICES.txt`.
