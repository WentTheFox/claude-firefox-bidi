#!/usr/bin/env node
import path from "node:path";
import { BidiClient } from "./bidi.js";
import { Browser } from "./browser.js";
import { appDir, clearStaleLock, launchFirefox } from "./launch.js";
import { requestRealBrowserAccess } from "./real.js";
import { chooseProfile, clearEndpoint, writeEndpoint } from "./profiles.js";

// Used by CLAUDE_FIREFOX_DEBUG to report how long the MCP handshake took.
const started = Date.now();

const USAGE = `Usage: claude-firefox-bidi <command> [options]

Commands:
  mcp                 Run the MCP server on stdio (MCP clients start this)
  probe               Launch Firefox, open example.com and print a report
  --help              Print this help

Options:
  --headless          Run Firefox without a window
  --profile <dir>     Use this profile directory instead of the default

Environment:
  FIREFOX_BIN             Path to the firefox executable
  CLAUDE_FIREFOX_HOME     Where the default profile lives (${appDir()})
  CLAUDE_FIREFOX_HEADLESS Set to 1 to run Firefox without a window
  CLAUDE_FIREFOX_DEBUG    Set to 1 for startup diagnostics on stderr
`;

// Firefox accepts a single BiDi session per browser, so parallel sessions cannot
// share one; profiles.js hands each session the next free profile.

function parseArgv(argv) {
  const flag = (name) => {
    const index = argv.indexOf(name);
    return index > -1 ? argv[index + 1] : undefined;
  };
  return {
    command: argv.find((arg) => !arg.startsWith("-")) ?? "mcp",
    headless: argv.includes("--headless") || process.env.CLAUDE_FIREFOX_HEADLESS === "1",
    profile: flag("--profile"),
    help: argv.includes("--help") || argv.includes("-h"),
  };
}

let state = null;
let starting = null;
// Firefox is recorded here as soon as it is spawned, so a disconnect during the
// first tool call can kill it before it ever becomes `state`.
let pending = null;

// Concurrent first calls must not each spawn a browser; the loser's window would
// be orphaned the moment `state` is overwritten.
async function startBrowser(args) {
  const profile = chooseProfile({ profile: args.profile });
  let launched;
  try {
    launched = await launchFirefox({
      headless: args.headless,
      profileDir: profile,
      onSpawn: (child) => {
        pending = { child, profile };
      },
    });
  } catch (err) {
    // launchFirefox already kills a browser that failed to start.
    pending = null;
    throw err;
  }
  let bidi;
  try {
    bidi = await BidiClient.open(launched.wsUrl);
  } catch (err) {
    pending = null;
    launched.child.kill();
    clearEndpoint(profile);
    throw new Error(`${err.message}\nProfile: ${launched.profile}`);
  }

  writeEndpoint(profile, {
    wsUrl: launched.wsUrl,
    firefoxPid: launched.child.pid,
    serverPid: process.pid,
    startedAt: new Date().toISOString(),
  });
  // Route downloads to a per-profile folder instead of letting Firefox open
  // its native save dialog. The tool can change this later; keep starting if
  // the Firefox build lacks browser.setDownloadBehavior and report it there.
  const browser = new Browser(bidi, { downloadsFolder: path.join(profile, "downloads") });
  try {
    await browser.setDownloadBehavior({ mode: "allowed" });
  } catch {}
  state = { bidi, child: launched.child, profile, wsUrl: launched.wsUrl, browser };
  pending = null;
  return state.browser;
}

// Attaching to the user's own Firefox. Reached only from the use_real_browser
// tool, never from ensureBrowser, so no failure or default can fall into it.
async function attachRealBrowser({ port } = {}) {
  const { wsUrl, relaunched } = await requestRealBrowserAccess({ port });
  // Never leave an agent-owned browser running alongside; the active browser is
  // either the dedicated one or the real one.
  await closeBrowser();
  const bidi = await BidiClient.open(wsUrl);
  const browser = new Browser(bidi, { ownedTabsOnly: true });
  try {
    await browser.createTab();
  } catch (err) {
    await bidi.end().catch(() => {});
    throw err;
  }
  state = { bidi, child: null, profile: null, wsUrl, browser, real: true };
  return { version: bidi.capabilities?.browserVersion ?? null, relaunched };
}

function ensureBrowser(args) {
  if (state?.real && state.bidi.closed) {
    // Do not quietly swap the user's browser for a fresh dedicated one mid-task.
    state = null;
    return Promise.reject(
      new Error(
        "The connection to the user's real Firefox ended (it was closed or restarted). " +
          "Browser tools will now use the dedicated browser again unless use_real_browser is called " +
          "and the user confirms again.",
      ),
    );
  }
  if (state?.bidi && !state.bidi.closed) return Promise.resolve(state.browser);
  if (!starting) {
    const previous = state;
    state = null;
    previous?.bidi?.end().catch(() => {});
    starting = startBrowser(args).finally(() => {
      starting = null;
    });
  }
  return starting;
}

// Closes Firefox and releases the profile, but leaves the MCP server running so a
// later tool call can launch a fresh browser.
async function closeBrowser() {
  if (starting) await starting.catch(() => {});
  if (!state) return false;
  const { bidi, child, profile, real } = state;
  state = null;
  if (real) {
    // The user's browser is not ours to close: end the session and leave it be.
    await bidi.end().catch(() => {});
    return "detached";
  }
  try {
    await bidi.send("browser.close", {}, { timeoutMs: 3000 });
  } catch {}
  if (child) {
    const exited = await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve(true);
      const timer = setTimeout(() => resolve(false), 4000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    if (!exited) child.kill();
  }
  // The endpoint is removed last: while it exists another server treats this
  // profile as taken, so nothing can claim it mid-teardown.
  clearStaleLock(profile);
  clearEndpoint(profile);
  await bidi.end().catch(() => {});
  return true;
}

async function main() {
  const args = parseArgv(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return;
  }

  let stopping = false;

  const shutdown = async (code = 0) => {
    if (stopping) return;
    stopping = true;
    if (pending) {
      // The client went away while Firefox was still starting; kill the window
      // rather than leave it orphaned.
      const { child, profile } = pending;
      pending = null;
      try {
        child.kill();
      } catch {}
      clearStaleLock(profile);
      clearEndpoint(profile);
    }
    await closeBrowser();
    process.exitCode = code;
    // Nothing else should keep the loop alive.
    setTimeout(() => process.exit(code), 100).unref();
  };

  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));

  if (args.command === "probe") {
    const browser = await ensureBrowser(args);
    await browser.createTab("https://example.com");
    const shot = await browser.screenshot();
    console.log("endpoint :", state.wsUrl);
    console.log("firefox  :", state.bidi.capabilities?.browserVersion);
    console.log("profile  :", state.profile);
    console.log("tab url  :", shot.url);
    console.log("png bytes:", Buffer.from(shot.data, "base64").length);
    console.log("--- read_page ---");
    console.log(await browser.readPage({ maxDepth: 4 }));
    await shutdown(0);
    return;
  }

  if (args.command !== "mcp") {
    console.error(USAGE);
    await shutdown(1);
    return;
  }

  process.stdin.on("end", () => shutdown(0));
  // No browser is launched here. It starts on the first tool call, so a session
  // that never uses the browser never opens a window.
  let runMcp;
  try {
    ({ runMcp } = await import("./server.js"));
  } catch (err) {
    // Without this the client only sees a timeout when node_modules is missing.
    const hint = err?.code === "ERR_MODULE_NOT_FOUND" ? ' Run "npm install" in the server directory.' : "";
    console.error(`claude-firefox-bidi: cannot load the MCP server (${err.message}).${hint}`);
    await shutdown(1);
    return;
  }
  await runMcp({ getBrowser: () => ensureBrowser(args), closeBrowser, attachRealBrowser });
  if (process.env.CLAUDE_FIREFOX_DEBUG === "1") {
    console.error(
      `claude-firefox-bidi: MCP ready in ${Date.now() - started}ms (pid ${process.pid}, node ${process.version})`,
    );
  }
}

main().catch((err) => {
  console.error(`claude-firefox-bidi: ${err.message}`);
  process.exit(1);
});
