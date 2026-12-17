import { spawn } from "node:child_process";
import fs from "node:fs";
import { appDir, waitForBidiUrl } from "./launch.js";

// Finding the user's own Firefox and, with their consent, restarting it with the
// remote debugging port open. Nothing here runs unless the user has approved a
// dialog (see real.js), and nothing here ever force-kills a browser.
//
// No polling: waiting for the old Firefox to exit uses a blocking OS command
// (Wait-Process / tail --pid / caffeinate -w), and waiting for the new one to be
// ready watches its log file for the "listening" line.

const FIREFOX_EXE = /(^|[\\/])firefox(-bin|\.exe)?$/i;
// Only profile selection is carried over to the relaunch. Anything else a
// shortcut passed (-osint, -url ...) would reopen pages or change behaviour.
const KEPT_FLAGS = new Map([
  ["-profile", true], ["--profile", true], ["-p", true], ["--profilemanager", false],
  ["-no-remote", false], ["--no-remote", false],
]);

// Splits a Windows-style command line, honouring double quotes.
export function splitCommandLine(line) {
  const out = [];
  const re = /"((?:[^"\\]|\\.)*)"|(\S+)/g;
  let m;
  while ((m = re.exec(line))) out.push(m[1] !== undefined ? m[1].replace(/\\"/g, '"') : m[2]);
  return out;
}

export function describeProcess({ pid, ppid = null, args }) {
  const flagValue = (...names) => {
    for (let i = 1; i < args.length; i += 1) {
      const eq = names.find((n) => args[i].toLowerCase().startsWith(`${n}=`));
      if (eq) return args[i].slice(eq.length + 1);
      if (names.includes(args[i].toLowerCase())) return args[i + 1];
    }
    return undefined;
  };
  const rawPort = flagValue("-remote-debugging-port", "--remote-debugging-port");
  const hasFlag = args.some((a) => /^--?remote-debugging-port(=|$)/i.test(a));
  const port = Number(rawPort);
  return {
    pid,
    ppid,
    exe: args[0],
    isChild: args.some((a) => a === "-contentproc"),
    profile: flagValue("-profile", "--profile"),
    debugging: hasFlag,
    // 0 means "pick one" and is only discoverable from Firefox's own output.
    debugPort: Number.isInteger(port) && port > 0 ? port : null,
    args,
  };
}

// Our own dedicated browser must never be mistaken for the user's.
export function isOurs(process, ours = appDir()) {
  const line = process.args.join(" ").toLowerCase();
  return line.includes(ours.toLowerCase()) || line.includes("claude-firefox-bidi");
}

async function capture(command, args) {
  return new Promise((resolve) => {
    let out = "";
    let child;
    try {
      child = spawn(command, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    } catch {
      return resolve(null);
    }
    child.stdout.on("data", (c) => {
      out += c;
    });
    child.on("error", () => resolve(null));
    child.on("close", (code) => resolve(code === 0 ? out : null));
  });
}

export async function listFirefoxProcesses(platform = process.platform) {
  if (platform === "win32") {
    const script =
      "Get-CimInstance Win32_Process -Filter \"Name='firefox.exe'\" | " +
      "Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress";
    const out = await capture("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);
    if (!out || !out.trim()) return [];
    const rows = [].concat(JSON.parse(out));
    return rows.filter((r) => r.CommandLine).map((r) => ({ pid: r.ProcessId, ppid: r.ParentProcessId, args: splitCommandLine(r.CommandLine) }));
  }
  if (platform === "linux") {
    const found = [];
    for (const name of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const args = fs.readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0").filter(Boolean);
        if (!args.length || !FIREFOX_EXE.test(args[0])) continue;
        const status = fs.readFileSync(`/proc/${name}/status`, "utf8");
        const ppid = Number(/^PPid:\s*(\d+)/m.exec(status)?.[1]);
        found.push({ pid: Number(name), ppid: Number.isInteger(ppid) ? ppid : null, args });
      } catch {}
    }
    return found;
  }
  const out = await capture("ps", ["-axo", "pid=,ppid=,args="]);
  if (!out) return [];
  return out
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter(Boolean)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), args: m[3].split(/\s+/) }))
    .filter((p) => FIREFOX_EXE.test(p.args[0]));
}

// The user's main Firefox processes (content/GPU helpers and our own dedicated
// browser filtered out), described.
// Firefox's launcher (and some wrappers) run a main-looking process whose parent is
// the real one; counting both would read as two instances.
export function topLevelOnly(processes) {
  const pids = new Set(processes.map((p) => p.pid));
  return processes.filter((p) => !pids.has(p.ppid));
}

export async function findUserFirefox(list = listFirefoxProcesses) {
  const main = (await list()).map(describeProcess).filter((p) => !p.isChild && !isOurs(p));
  return topLevelOnly(main);
}

// Relaunch arguments: the same profile selection, plus the debugging port.
export function relaunchArgs(running, port) {
  const kept = [];
  const args = running?.args ?? [];
  for (let i = 1; i < args.length; i += 1) {
    const key = args[i].toLowerCase();
    if (!KEPT_FLAGS.has(key)) continue;
    kept.push(args[i]);
    if (KEPT_FLAGS.get(key) && args[i + 1] !== undefined) kept.push(args[(i += 1)]);
  }
  return [...kept, "-remote-debugging-port", String(port)];
}

// Asks Firefox to close like a person would (so it can save its session and show
// its own "close N tabs?" prompt). Never forces.
export async function requestQuit(proc, platform = process.platform) {
  if (platform === "win32") {
    await capture("taskkill.exe", ["/PID", String(proc.pid)]);
  } else if (platform === "darwin") {
    await capture("osascript", ["-e", 'tell application "Firefox" to quit']);
  } else {
    process.kill(proc.pid, "SIGTERM");
  }
}

// Blocks on an OS command until the process is gone, or gives up. Resolves true
// when Firefox exited.
export function waitForExit(proc, { timeoutMs = 60_000, platform = process.platform } = {}) {
  const seconds = Math.ceil(timeoutMs / 1000);
  const [command, args] =
    platform === "win32"
      ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
          `Wait-Process -Id ${Number(proc.pid)} -Timeout ${seconds} -ErrorAction SilentlyContinue; if (Get-Process -Id ${Number(proc.pid)} -ErrorAction SilentlyContinue) { exit 1 } else { exit 0 }`]]
      : platform === "darwin"
        ? ["caffeinate", ["-i", "-w", String(proc.pid)]]
        : ["tail", [`--pid=${Number(proc.pid)}`, "-f", "/dev/null"]];
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { stdio: "ignore", windowsHide: true });
    } catch {
      return resolve(false);
    }
    // The timer only bounds a blocking wait; it never re-checks anything.
    const timer = setTimeout(() => {
      child.kill();
      resolve(false);
    }, timeoutMs + 2000);
    child.on("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
  });
}

// Starts Firefox detached and resolves once it reports its BiDi endpoint (the same
// event-driven stderr wait the dedicated launch uses). The pipes are dropped
// afterwards so the browser does not depend on this server staying alive.
export async function startFirefox(exe, args) {
  const child = spawn(exe, args, { stdio: ["ignore", "pipe", "pipe"], detached: true, windowsHide: false });
  child.on("error", () => {});
  try {
    await waitForBidiUrl(child);
  } finally {
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
  }
}
