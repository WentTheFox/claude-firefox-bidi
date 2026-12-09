#!/usr/bin/env node
import { BidiClient } from "./bidi.js";
import { Browser } from "./browser.js";
import { appDir, launchFirefox } from "./launch.js";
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
`;

function parseArgv(argv) {
  const flag = (name) => {
    const index = argv.indexOf(name);
    return index > -1 ? argv[index + 1] : undefined;
  };
  return {
    command: argv.find((arg) => !arg.startsWith("-")) ?? "mcp",
    headless: argv.includes("--headless"),
    profile: flag("--profile"),
    help: argv.includes("--help") || argv.includes("-h"),
  };
}

async function main() {
  const args = parseArgv(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return;
  }

  const { child, wsUrl, profile } = await launchFirefox({
    headless: args.headless,
    profileDir: args.profile,
  });

  let bidi;
  try {
    bidi = await BidiClient.open(wsUrl);
  } catch (err) {
    child.kill();
    throw new Error(
      `${err.message}\nProfile: ${profile}\n` +
        "If another Claude session is already driving Firefox with this profile, close it first " +
        "or pass --profile <other dir>.",
    );
  }

  const browser = new Browser(bidi);
  let stopping = false;

  const shutdown = async (code = 0) => {
    if (stopping) return;
    stopping = true;
    try {
      await bidi.send("browser.close", {}, { timeoutMs: 3000 });
    } catch {}
    await bidi.end().catch(() => {});
    child.kill();
    process.exitCode = code;
    // Firefox is gone; nothing else will keep the loop alive.
    setTimeout(() => process.exit(code), 100).unref();
  };

  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));

  if (args.command === "probe") {
    await browser.createTab("https://example.com");
    const shot = await browser.screenshot();
    console.log("endpoint :", wsUrl);
    console.log("firefox  :", bidi.capabilities?.browserVersion);
    console.log("profile  :", profile);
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
  await runMcp({ browser });
}

main().catch((err) => {
  console.error(`claude-firefox-bidi: ${err.message}`);
  process.exit(1);
});
