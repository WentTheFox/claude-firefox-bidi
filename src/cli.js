#!/usr/bin/env node
import { BidiClient } from "./bidi.js";
import { Browser } from "./browser.js";
import { appDir, clearStaleLock, launchFirefox } from "./launch.js";
import { chooseProfile, clearEndpoint, writeEndpoint } from "./profiles.js";
import { runMcp } from "./server.js";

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

// Concurrent first calls must not each spawn a browser; the loser's window would
// be orphaned the moment `state` is overwritten.
async function startBrowser(args) {
  const profile = chooseProfile({ profile: args.profile });
  const launched = await launchFirefox({ headless: args.headless, profileDir: profile });
  let bidi;
  try {
    bidi = await BidiClient.open(launched.wsUrl);
  } catch (err) {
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
  state = { bidi, child: launched.child, profile, wsUrl: launched.wsUrl, browser: new Browser(bidi) };
  return state.browser;
}

function ensureBrowser(args) {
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
    if (state) {
      const { bidi, child, profile } = state;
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
    }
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
  await runMcp({ getBrowser: () => ensureBrowser(args) });
}

main().catch((err) => {
  console.error(`claude-firefox-bidi: ${err.message}`);
  process.exit(1);
});
