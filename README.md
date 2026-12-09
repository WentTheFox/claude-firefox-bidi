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
node src/cli.js probe --headless     # sanity check: opens example.com, prints a report
```

Register it with Claude Code:

```bash
claude mcp add --scope user firefox-bidi -- node "<repo>/src/cli.js" mcp
```

Then ask Claude to open something. The server starts Firefox itself.

Options and environment:

| Setting | Effect |
|---|---|
| `--headless` | run Firefox without a window |
| `--profile <dir>` | use another profile directory |
| `FIREFOX_BIN` | path to the `firefox` executable |
| `CLAUDE_FIREFOX_HOME` | where the default profile lives |

Default profile: `%LOCALAPPDATA%\claude-firefox-bidi\profile` (Windows),
`~/Library/Application Support/claude-firefox-bidi/profile` (macOS),
`~/.local/share/claude-firefox-bidi/profile` (Linux).

## Tools

| Tool | What it does |
|---|---|
| `tabs_context` | list tabs (id, URL, which one is active) |
| `tabs_create` / `tabs_close` | open a tab (optionally at a URL) / close one |
| `navigate` | load a URL and wait for the load event |
| `screenshot` | PNG of the active tab |
| `read_page` | text outline of roles, names and `ref_N` handles |
| `get_page_text` | readable body text, preferring `main`/`article` |
| `click` | real mouse click by `ref` or by `x`/`y`; reports navigation |
| `type` | real keystrokes into the focused element |
| `press_key` | one key or chord: `Enter`, `Tab`, `ctrl+a`, `PageDown` |
| `evaluate` | evaluate JS in the page and return JSON |

Typical loop: `read_page` → `click {ref}` → `type {text}` → `press_key {Enter}` →
`screenshot`. Coordinates are CSS pixels in the viewport.

## What you give up

This is the honest list, not a footnote.

1. **It is not your browser.** Separate profile, so no existing logins, cookies or
   extensions. That is the point — it is isolation instead of per-site consent — but
   anything requiring your real session will need you to log in inside it.
2. **`navigator.webdriver` is true.** Cloudflare and similar may challenge or block.
3. **One BiDi session at a time.** Firefox accepts a single client; a stale session
   gives `Maximum number of active sessions` until the browser exits or `session.end`
   runs. Likewise one running instance per profile directory.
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
| `src/cli.js` | entry point: `mcp` / `probe`, launch, shutdown |
| `src/launch.js` | find Firefox, dedicated profile, port 0, parse the BiDi URL |
| `src/bidi.js` | ~120-line BiDi JSON-RPC client over the global `WebSocket` |
| `src/browser.js` | tabs, navigation, screenshot, trusted input, refs |
| `src/page-functions.js` | page-side functions, stringified into the BiDi sandbox |
| `src/server.js` | MCP tool schemas and dispatch |

## License

MIT. See [LICENSE](LICENSE).

## Next steps worth doing

1. `read_network_requests` from `network.beforeRequestSent` / `network.responseCompleted`.
2. Console capture via `script.addPreloadScript` in the sandbox.
3. `wait` conditions (element visible, network idle) so clicks can be reliable by ref.
4. Options page or env-driven profile switching, so several sessions can run in parallel.
5. `file_upload` via `input.setFiles` (BiDi has it, and it is trusted).
