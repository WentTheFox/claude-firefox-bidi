import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const REQUEST_TIMEOUT_MS = 20_000;

function startClient(home) {
  const child = spawn(process.execPath, [cli, "mcp"], {
    env: { ...process.env, CLAUDE_FIREFOX_HOME: home },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const waiting = new Map();
  let buffer = "";

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      const settle = waiting.get(message.id);
      if (!settle) continue;
      waiting.delete(message.id);
      settle(message);
    }
  });

  // Requests must never hang a test run, so every one has its own deadline.
  const request = (id, method, params) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new Error(`${method} did not answer within ${REQUEST_TIMEOUT_MS / 1000}s`));
      }, REQUEST_TIMEOUT_MS);
      waiting.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  return { child, request };
}

test("the MCP handshake answers without launching Firefox", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cfb-mcp-"));
  const { child, request } = startClient(home);
  t.after(() => {
    child.kill();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const init = await request(1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "cfb-test", version: "0" },
  });
  assert.equal(init.result.serverInfo.name, "claude-firefox-bidi");
  assert.equal(init.result.capabilities.tools !== undefined, true);

  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

  const list = await request(2, "tools/list", {});
  const names = list.result.tools.map((tool) => tool.name);
  assert.equal(names.length, 18);
  assert.ok(names.includes("use_real_browser"));
  assert.ok(names.includes("browser_close"));
  assert.ok(names.includes("tabs_context"));
  assert.ok(names.includes("file_upload"));
  assert.ok(names.includes("set_download_behavior"));

  // Starting the browser is the first tool call's job, not the handshake's.
  assert.equal(fs.existsSync(path.join(home, "profile")), false);
});
