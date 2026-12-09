import fs from "node:fs";
import path from "node:path";
import { appDir, clearStaleLock, profileLocked } from "./launch.js";

// Firefox permits a single BiDi session per browser, so parallel sessions cannot
// share one. Each takes the next free profile instead of fighting over a locked
// one, which is what produces Firefox's "already running" dialog and a window
// that never loads anything.
export const MAX_PROFILES = 8;

const ENDPOINT_FILE = ".claude-firefox-bidi.json";

export function endpointFile(profile) {
  return path.join(profile, ENDPOINT_FILE);
}

export function readEndpoint(profile) {
  try {
    const info = JSON.parse(fs.readFileSync(endpointFile(profile), "utf8"));
    return typeof info?.wsUrl === "string" ? info : null;
  } catch {
    return null;
  }
}

export function writeEndpoint(profile, info) {
  fs.writeFileSync(endpointFile(profile), JSON.stringify(info, null, 2));
}

export function clearEndpoint(profile) {
  try {
    fs.unlinkSync(endpointFile(profile));
  } catch {}
}

export function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to someone else.
    return err?.code === "EPERM";
  }
}

// Busy means the browser is alive: either the PID recorded at launch answers, or a
// lock survived the stale-lock cleanup. A bare lock is not enough on Windows,
// because Firefox leaves parent.lock behind when it is killed.
export function profileBusy(profile, isAlive = processAlive) {
  const saved = readEndpoint(profile);
  const recorded = Number(saved?.firefoxPid);
  if (Number.isInteger(recorded) && isAlive(recorded)) return true;
  clearEndpoint(profile);
  clearStaleLock(profile);
  return profileLocked(profile);
}

export function chooseProfile({ profile, max = MAX_PROFILES, isAlive } = {}) {
  const base = profile ?? path.join(appDir(), "profile");
  const candidates = profile
    ? [base]
    : Array.from({ length: max }, (_, index) => (index === 0 ? base : `${base}-${index + 1}`));

  for (const candidate of candidates) {
    if (!profileBusy(candidate, isAlive)) return candidate;
  }

  throw new Error(
    profile
      ? `Profile ${profile} is already in use by another Firefox. ` +
        "Close that window, or pass a different --profile."
      : `All ${max} browser profiles are in use. Close an unused Claude Firefox window and retry.`,
  );
}
