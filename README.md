# claude-firefox-bidi

Drive Firefox from Claude Code over **WebDriver BiDi**. No browser extension, no native
messaging host, no registry entries, no pipe. One process that Claude Code spawns.

```
Claude Code ──stdio MCP──▶ src/cli.js ──WebSocket──▶ Firefox remote agent
                                          ws://127.0.0.1:<port>/session
```

Firefox launches itself with `-remote-debugging-port` and reports the port on stderr, so
there is no fixed port to collide on and nothing to install.

## Why this shape

| Concern | Extension (e.g. llyfn) | This |
|---|---|---|
| Install footprint | add-on + native host + registry + app dir | one npm dependency |
| Input trust | synthetic, `isTrusted: false` | **real, `isTrusted: true`** |
| Browser | your daily profile | a dedicated profile |
| Site consent | none (`<all_urls>`) | none — but there is nothing to consent to |
| `navigator.webdriver` | absent | **present** |

Verified on Firefox 161.0.1 / Node 24, headless, Windows:

- `session.new` → tab → navigate → screenshot, all over raw BiDi.
- `input.performActions` produces `isTrusted: true` for `pointerdown`, `mousedown`,
  `pointerup`, `mouseup` and `click`. This is the thing an extension cannot do: CSS
  `:hover`, native `<select>` popups and trusted-event-only sites all work.
- A BiDi sandbox persists globals across calls and is invisible to the page, which is
  where the element refs live (no `data-*` attributes, no page-visible globals).

## Requirements

- Firefox 140 or newer (BiDi is built in; no geckodriver, no Selenium)
- Node 22 or newer (uses the built-in `WebSocket`)

## Quick start

```bash
npm install
npm test                              # profile selection: locks, stale records, exhaustion
node src/cli.js probe --headless      # sanity check: opens example.com, prints a report
```

Register it with Claude Code:

```bash
claude mcp add --scope user firefox-bidi -- node "<repo>/src/cli.js" mcp
```

Then ask Claude to open something. The server starts Firefox itself, on the first tool
call — a session that never touches the browser never opens a window.

Options and environment:

| Setting | Effect |
|---|---|
| `--headless` | run Firefox without a window |
| `--profile <dir>` | use another profile directory |
| `FIREFOX_BIN` | path to the `firefox` executable |
| `CLAUDE_FIREFOX_HOME` | where the default profile lives |
| `CLAUDE_FIREFOX_HEADLESS=1` | same as `--headless`, for MCP configs that cannot pass args |
| `CLAUDE_FIREFOX_DEBUG=1` | print startup timing and readiness on stderr |

Default profile: `%LOCALAPPDATA%\claude-firefox-bidi\profile` (Windows),
`~/Library/Application Support/claude-firefox-bidi/profile` (macOS),
`~/.local/share/claude-firefox-bidi/profile` (Linux).

Firefox allows one BiDi session per browser, so parallel Claude sessions cannot share
one. The second session takes `profile-2`, the third `profile-3`, up to `profile-8`,
each its own window. Each profile records the Firefox PID it belongs to, so a browser
that a crashed session left behind is detected and reclaimed rather than blocking the
profile forever.

## Tools

| Tool | What it does |
|---|---|
| `tabs_context` | list tabs (id, URL, which one is active) |
| `browser_close` | close Firefox when done; the next tool call relaunches it |
| `tabs_create` / `tabs_close` | open a tab (optionally at a URL) / close one |
| `navigate` | load a URL and wait for the load event |
| `resize_viewport` | set the tab's viewport (and optional DPR) like devtools responsive mode; no args resets |
| `screenshot` | PNG of the active tab; `fullPage: true` captures the whole scrollable page |
| `read_page` | text outline of roles, names and `ref_N` handles |
| `get_page_text` | readable body text, preferring `main`/`article` |
| `click` | real mouse click by `ref` or by `x`/`y`; reports navigation |
| `type` | real keystrokes into the focused element |
| `press_key` | one key or chord: `Enter`, `Tab`, `ctrl+a`, `PageDown` |
| `evaluate` | evaluate JS in the page and return JSON |
| `file_upload` | set files on an `<input type="file">` by `ref` or `selector`, without the native picker |
| `set_download_behavior` | inspect or change download handling (allowed folder, denied, default) |
| `extension_install` | install an unpacked directory or `.xpi`/`.zip` as a temporary add-on |
| `extension_uninstall` | remove an installed extension by id |

Typical loop: `read_page` → `click {ref}` → `type {text}` → `press_key {Enter}` →
`screenshot`. Coordinates are CSS pixels in the viewport.

## File uploads and downloads

Native file dialogs are outside WebDriver BiDi, so clicking an
`<input type="file">` or a download link used to open an OS picker the server
could not drive. Both now go through BiDi commands instead:

```jsonc
// file_upload — set files without opening a file picker
{ "ref": "ref_7", "files": ["D:\\temp\\report.pdf"] }
{ "selector": "input[type=file]", "files": [] }  // hidden input; [] clears
```

`file_upload` uses `input.setFiles`. The page receives normal `input` and
`change` events, and paths resolve on the machine running Firefox. Use a
`selector` when the input itself is hidden behind a styled button.

Downloads are configured at browser startup to save silently into the profile's
`downloads` folder — `%LOCALAPPDATA%\claude-firefox-bidi\profile\downloads` on
Windows, the equivalent `profile/downloads` next to the profile on macOS/Linux —
so Firefox's Save As dialog never blocks automation. `set_download_behavior`
with no arguments reports the current folder; pass `{ "mode": "allowed",
"folder": "D:\\downloads" }` to choose another folder, `{ "mode": "denied" }` to
block downloads, or `{ "mode": "default" }` to restore Firefox's own behavior.

## Temporary extensions

`extension_install` uses WebDriver BiDi's `webExtension.install`, so an add-on can
be loaded without visiting `about:debugging` or signing anything (an unpacked
directory needs no signature). It is a temporary install: Firefox removes it when
the browser closes.

```jsonc
// extension_install
{ "path": "D:\\Git\\WentTheFox\\github-build-progress-bar\\dist\\firefox" }

// result
{ "installed": "actions-build-progress@wentthefox.dev", "type": "path", "path": "…\\dist\\firefox" }
```

Pass `"type": "archive"` to force an `.xpi`/`.zip` interpretation; by default a
directory installs as an unpacked extension and an archive by its suffix. Then
navigate somewhere and use `evaluate` or `screenshot` to check the extension's
effect. `extension_uninstall` takes the returned id.

## Using your real Firefox (opt-in, per request)

By default the agent only ever drives its own dedicated browser. The `use_real_browser`
tool lets it attach to *your* Firefox instead, under strict conditions:

- **Never automatic.** Nothing falls back to it: not a failed launch, not a login wall.
  The tool description tells agents to call it only when you explicitly ask.
- **A native dialog every time.** Yes/No, defaulting to No, shown by the OS
  (PowerShell on Windows, `osascript` on macOS, `zenity` or `kdialog` on Linux). The agent
  cannot answer it and its text is fixed by the server, not supplied by the agent. If no
  dialog can be shown, or it times out after 60 s, access is refused.
- **Restart offered, never silent.** A normal Firefox has no BiDi endpoint. The server
  looks for your Firefox (ignoring its own dedicated browser and helper processes). If
  it is already listening, you get the plain Yes/No dialog. If it is running without
  remote debugging, or not running at all, the *same single dialog* instead asks to
  close and restart it with `-remote-debugging-port` (default 9222; the tool takes an
  optional `port`). It asks Firefox to quit normally, so Firefox's own "close N tabs?"
  prompt still applies, and it never force-kills: if Firefox does not close, it stops and
  says so. The restart keeps only your profile selection (`-profile`, `-P`), not other
  flags. Tabs return only if Firefox is set to restore them, otherwise via
  History > Restore Previous Session; the dialog says so. Several separate Firefox
  instances are refused rather than guessed between. The server only ever connects to
  `127.0.0.1`. Waiting is event-driven (a blocking `Wait-Process` / `tail --pid` /
  `caffeinate -w`, then Firefox's own stderr), with no polling loops.
- **Its own tabs only.** It opens a fresh tab; your other tabs are not listed, driven or
  closable. Extension and download-behavior tools are disabled in this mode.
- **`browser_close` only detaches.** Your Firefox is never closed. If it goes away
  mid-task the next call reports that instead of quietly launching the dedicated browser.

Caveat: the tab is still your session, so everything it can reach (cookies, logins) is
yours, and a click that opens a popup creates a tab outside the agent's view.

## What you give up

This is the honest list, not a footnote.

1. **It is not your browser** (unless you ask, see above). Separate profile, so no existing logins, cookies or
   extensions. That is the point — it is isolation instead of per-site consent — but
   anything requiring your real session will need you to log in inside it.
2. **`navigator.webdriver` is true.** Cloudflare and similar may challenge or block.
3. **One BiDi session at a time.** Firefox accepts a single client, so two sessions
   cannot drive the same browser; each gets the next profile directory instead. A
   second launch into a profile that is already locked is refused up front rather
   than left to hang on Firefox's "already running" dialog.
4. **No console or network capture yet.** The protocol supports network events and we
   have not wired them; reading a page's `console` needs a `script.addPreloadScript`
   shim. Both are straightforward follow-ups, not blockers.
5. **`read_page` is a DOM approximation of an accessibility tree**, not the real one —
   BiDi has no accessibility module. It covers roles, names, values, checked/disabled
   and link targets, and hides password and card values.
6. **Typed text is per-character key events.** Correct and trusted, but slower than an
   "insert text" call for long strings (BiDi has no such command).
7. **No per-site permission prompts.** If you want those, the extension route is the
   only way; this route buys isolation instead.

## Files

| File | Role |
|---|---|
| `src/cli.js` | entry point: `mcp` / `probe`, lazy start, shutdown |
| `src/launch.js` | find Firefox, dedicated profile, port 0, parse the BiDi URL, lock probe |
| `src/profiles.js` | profile allocation, endpoint records, stale-lock reclaim |
| `src/bidi.js` | ~120-line BiDi JSON-RPC client over the global `WebSocket` |
| `src/browser.js` | tabs, navigation, screenshot, trusted input, refs |
| `src/page-functions.js` | page-side functions, stringified into the BiDi sandbox |
| `src/server.js` | MCP tool schemas and dispatch |
| `test/` | `node --test` coverage for profile selection and the MCP handshake |

## License

MIT. See [LICENSE](LICENSE).

## Next steps worth doing

1. `read_network_requests` from `network.beforeRequestSent` / `network.responseCompleted`.
2. Console capture via `script.addPreloadScript` in the sandbox.
3. `wait` conditions (element visible, network idle) so clicks can be reliable by ref.
4. A multiplexing proxy, so parallel sessions could share one browser instead of taking
   a profile each (Firefox permits only one BiDi session per browser).
