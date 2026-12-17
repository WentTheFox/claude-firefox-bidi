import { spawn } from "node:child_process";
import net from "node:net";
import { findFirefox } from "./launch.js";
import { findUserFirefox, relaunchArgs, requestQuit, startFirefox, waitForExit } from "./firefox-process.js";

// Attaching to the user's own, already-running Firefox. This is the one path that
// touches real logins and cookies, so it is deliberately narrow:
//
//  - it is never reached by default or as a fallback; only the use_real_browser
//    tool gets here, and that tool is described as "explicit user request only";
//  - every attach needs a native OS dialog that the agent cannot answer, built
//    from facts this server knows (never from agent-supplied text);
//  - with no way to show a dialog it refuses rather than proceeding.

export const DEFAULT_REAL_PORT = 9222;
export const CONFIRM_TIMEOUT_MS = 60_000;

export function realBrowserEndpoint(port = DEFAULT_REAL_PORT) {
  const value = Number(port);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`Invalid port "${port}": expected an integer between 1 and 65535.`);
  }
  // Loopback only, and fixed here rather than taken from the caller: the agent
  // supplies at most a port, never a host.
  return `ws://127.0.0.1:${value}/session`;
}

export function dialogText(port) {
  return {
    title: "Claude wants to control your real Firefox",
    message:
      `An AI agent asked to attach to your real Firefox (127.0.0.1:${port}).\n\n` +
      "It will be able to read and act on pages in your logged-in sessions, using your " +
      "cookies and saved logins. It will only open its own tabs, but everything those tabs " +
      "can reach is yours.\n\n" +
      "Only choose Yes if you asked for this. Otherwise choose No.",
  };
}

export function relaunchDialogText(port, running) {
  const state = running
    ? "Your Firefox is running without remote debugging. To let the agent use it, Firefox has to be CLOSED " +
      "and started again (it asks Firefox to quit normally and never forces it).\n\n" +
      "Unsaved form text and downloads in progress can be lost. Your tabs come back only if Firefox is set " +
      "to restore them; otherwise use History > Restore Previous Session.\n\n"
    : "Firefox is not running. It will be started with remote debugging so the agent can use it.\n\n";
  return {
    title: "Claude wants to restart your real Firefox",
    message:
      `An AI agent asked to use your real Firefox (127.0.0.1:${port}).\n\n` +
      state +
      "Once attached it can read and act on pages in your logged-in sessions. It will only open its own " +
      "tabs, but everything those tabs can reach is yours.\n\n" +
      "Only choose Yes if you asked for this. Otherwise choose No.",
  };
}

function run(command, args, { env = {}, timeoutMs = CONFIRM_TIMEOUT_MS + 5000 } = {}) {
  return new Promise((resolve) => {
    let out = "";
    let child;
    try {
      child = spawn(command, args, {
        env: { ...process.env, ...env },
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
    } catch {
      return resolve({ missing: true, code: null, out: "" });
    }
    const timer = setTimeout(() => {
      child.kill();
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ missing: err?.code === "ENOENT", code: null, out });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ missing: false, code, out });
    });
  });
}

// Text goes through the environment, never into a command line or script body.
const WINDOWS_SCRIPT = `
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.StartPosition = 'CenterScreen'
$owner.Opacity = 0
$owner.Show()
$answer = [System.Windows.Forms.MessageBox]::Show($owner, $env:CFB_MESSAGE, $env:CFB_TITLE, 'YesNo', 'Warning', 'Button2')
if ($answer -eq 'Yes') { exit 0 } else { exit 1 }
`;

const MAC_SCRIPT = `
set msg to system attribute "CFB_MESSAGE"
set ttl to system attribute "CFB_TITLE"
display dialog msg with title ttl with icon caution buttons {"No", "Yes"} default button "No" cancel button "No" giving up after 60
`;

// Resolves to { allowed, unavailable?, reason }. Anything that is not an explicit
// "yes" from a person is a refusal.
export async function nativeConfirm({ title, message }, platform = process.platform) {
  const env = { CFB_TITLE: title, CFB_MESSAGE: message };
  if (platform === "win32") {
    const encoded = Buffer.from(WINDOWS_SCRIPT, "utf16le").toString("base64");
    const result = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], { env });
    if (result.missing) return { allowed: false, unavailable: true, reason: "powershell.exe not found" };
    return { allowed: result.code === 0, reason: result.code === 0 ? "allowed" : "denied" };
  }
  if (platform === "darwin") {
    const result = await run("osascript", ["-e", MAC_SCRIPT], { env });
    if (result.missing) return { allowed: false, unavailable: true, reason: "osascript not found" };
    const allowed = result.code === 0 && /button returned:Yes/.test(result.out) && !/gave up:true/.test(result.out);
    return { allowed, reason: allowed ? "allowed" : "denied" };
  }
  const seconds = String(CONFIRM_TIMEOUT_MS / 1000);
  const zenity = await run("zenity", [
    "--question", "--title", title, "--text", message,
    "--default-cancel", "--timeout", seconds,
  ]);
  if (!zenity.missing) return { allowed: zenity.code === 0, reason: zenity.code === 0 ? "allowed" : "denied" };
  const kdialog = await run("kdialog", ["--title", title, "--yesno", message]);
  if (!kdialog.missing) return { allowed: kdialog.code === 0, reason: kdialog.code === 0 ? "allowed" : "denied" };
  return { allowed: false, unavailable: true, reason: "neither zenity nor kdialog is installed" };
}

// Cheap reachability check so a user is not shown a permission dialog for a
// browser that is not even listening.
export function portListening(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

// What the agent gets told when the user's Firefox is up but has no debugging.
async function relaunch({ running, port, deps }) {
  if (running) {
    await deps.quit(running);
    if (!(await deps.waitExit(running))) {
      throw new Error(
        "Firefox did not close (it may be showing a prompt, or the user cancelled). It was not forced. " +
          "Tell the user and let them decide; do not retry on your own.",
      );
    }
  }
  const exe = running?.exe ?? deps.findExe();
  if (!exe) throw new Error("Firefox was not found, so it cannot be started. Set FIREFOX_BIN.");
  await deps.start(exe, relaunchArgs(running, port));
}

// `confirm` and the process helpers are injectable so tests never open a dialog
// or touch a real browser. The defaults are the only implementations shipped.
export async function requestRealBrowserAccess({
  port,
  confirm = nativeConfirm,
  listening = portListening,
  find = findUserFirefox,
  quit = requestQuit,
  waitExit = waitForExit,
  start = startFirefox,
  findExe = findFirefox,
} = {}) {
  const deps = { quit, waitExit, start, findExe };
  const user = await find();
  if (user.length > 1) {
    throw new Error(
      "Several separate Firefox instances are running, so it is unclear which one is meant. " +
        "Ask the user to close the extras or to start the one they want with -remote-debugging-port.",
    );
  }
  const running = user[0] ?? null;
  // The port is the caller's, else the one the running Firefox already uses.
  const chosen = port ?? running?.debugPort ?? DEFAULT_REAL_PORT;
  const wsUrl = realBrowserEndpoint(chosen);

  const reachable = await listening(Number(chosen));
  const needsRelaunch = !reachable;
  const verdict = await confirm(needsRelaunch ? relaunchDialogText(Number(chosen), running) : dialogText(Number(chosen)));
  if (verdict?.allowed !== true) {
    if (verdict?.unavailable) {
      throw new Error(
        `Cannot ask the user for permission (${verdict.reason}), so the real browser stays off limits. ` +
          "Continue with the dedicated browser, or ask the user to install a dialog tool.",
      );
    }
    throw new Error(
      "The user declined, or did not answer, the request to use their real Firefox. " +
        "Do not ask again unless they tell you to; continue with the dedicated browser.",
    );
  }
  if (needsRelaunch) await relaunch({ running, port: chosen, deps });
  return { wsUrl, relaunched: needsRelaunch, hadRunning: Boolean(running) };
}
