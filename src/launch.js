import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CANDIDATES = {
  win32: [
    "C:\\Program Files\\Mozilla Firefox\\firefox.exe",
    "C:\\Program Files (x86)\\Mozilla Firefox\\firefox.exe",
    "C:\\Program Files\\Firefox Developer Edition\\firefox.exe",
  ],
  darwin: [
    "/Applications/Firefox.app/Contents/MacOS/firefox",
    "/Applications/Firefox Developer Edition.app/Contents/MacOS/firefox",
  ],
  linux: ["/usr/bin/firefox", "/usr/lib/firefox/firefox", "/snap/bin/firefox", "/opt/firefox/firefox"],
};

export function findFirefox() {
  if (process.env.FIREFOX_BIN) return process.env.FIREFOX_BIN;
  for (const candidate of CANDIDATES[process.platform] ?? []) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function appDir() {
  if (process.env.CLAUDE_FIREFOX_HOME) return process.env.CLAUDE_FIREFOX_HOME;
  if (process.platform === "win32") {
    return path.join(process.env.LOCALAPPDATA ?? os.homedir(), "claude-firefox-bidi");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "claude-firefox-bidi");
  }
  return path.join(process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share"), "claude-firefox-bidi");
}

const BIDI_LINE = /WebDriver BiDi listening on (ws:\/\/[^\s]+)/;

// Firefox prints the assigned port on stderr, which is how port 0 stays race-free.
function waitForBidiUrl(child) {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Firefox started but never reported a WebDriver BiDi endpoint"));
    }, 30_000);

    const onData = (chunk) => {
      buffer += chunk.toString();
      if (buffer.length > 65_536) buffer = buffer.slice(-4096);
      const match = BIDI_LINE.exec(buffer);
      if (!match) return;
      cleanup();
      resolve(match[1]);
    };
    const onExit = (code) => {
      cleanup();
      reject(new Error(`Firefox exited with code ${code} before starting WebDriver BiDi`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.stderr.off("data", onData);
      child.stdout.off("data", onData);
      child.off("exit", onExit);
    };

    child.stderr.on("data", onData);
    child.stdout.on("data", onData);
    child.once("exit", onExit);
  });
}

// A running Firefox holds parent.lock open; a crashed one leaves the file behind
// unlocked. On Windows an open attempt distinguishes the two without touching the
// browser: a live lock comes back EBUSY. Elsewhere the lock is advisory and the
// file can be opened either way, so existence has to be trusted.
export function profileLocked(profile) {
  const lock = path.join(profile, "parent.lock");
  if (!fs.existsSync(lock)) return false;
  if (process.platform !== "win32") return true;
  try {
    fs.closeSync(fs.openSync(lock, "r+"));
    return false;
  } catch {
    return true;
  }
}

// Safe to call unconditionally: on Windows unlinking a held lock fails anyway, and
// on other platforms the lock is reported as live and left alone.
export function clearStaleLock(profile) {
  if (profileLocked(profile)) return;
  try {
    fs.unlinkSync(path.join(profile, "parent.lock"));
  } catch {}
}

export async function launchFirefox({ headless = false, port = 0, profileDir, onSpawn } = {}) {
  const binary = findFirefox();
  if (!binary) {
    throw new Error("Firefox not found. Set FIREFOX_BIN to the firefox executable, or install Firefox.");
  }

  const profile = profileDir ?? path.join(appDir(), "profile");
  fs.mkdirSync(profile, { recursive: true });

  // Launching into a locked profile does not fail fast: Firefox opens an
  // "already running" dialog and never reports a BiDi endpoint, so callers see a
  // 30 s hang plus a window nobody asked for. Refuse up front instead.
  if (profileLocked(profile)) {
    throw new Error(
      `Profile ${profile} is already in use by another Firefox. ` +
        "Close that window, or set CLAUDE_FIREFOX_HOME / --profile to a different directory. " +
        `If no Firefox is running, delete ${path.join(profile, "parent.lock")} and retry.`,
    );
  }

  const args = [
    "-no-remote",            // never attach to the user's running browser
    "-profile", profile,     // a separate, throwaway-by-design profile
    "-remote-debugging-port", String(port),
  ];
  if (headless) args.push("-headless");

  const child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: false });
  child.on("error", () => {});
  // Lets the caller own the process before the BiDi endpoint is known.
  if (onSpawn) onSpawn(child);

  let wsUrl;
  try {
    wsUrl = await waitForBidiUrl(child);
  } catch (err) {
    // A failed launch would otherwise leave Firefox running forever — the
    // "empty window" that appears and never closes.
    child.kill();
    throw err;
  }

  return {
    child,
    profile,
    // The agent logs the bare endpoint; the protocol lives at /session.
    wsUrl: `${wsUrl.replace(/\/+$/, "")}/session`,
  };
}
