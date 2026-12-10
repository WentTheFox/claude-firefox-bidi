import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { chooseProfile, clearEndpoint, endpointFile, profileBusy, writeEndpoint } from "../src/profiles.js";

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "cfb-"));
}

function profileDir(root, index = 1) {
  const dir = path.join(root, index === 1 ? "profile" : `profile-${index}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function fakeEndpoint(dir, firefoxPid) {
  writeEndpoint(dir, { wsUrl: "ws://127.0.0.1:1/session", firefoxPid, startedAt: new Date().toISOString() });
}

// A plain file stands in for the lock a killed Firefox leaves behind.
function writeLock(dir) {
  fs.writeFileSync(path.join(dir, "parent.lock"), "");
}

function withHome(home, fn) {
  const original = process.env.CLAUDE_FIREFOX_HOME;
  process.env.CLAUDE_FIREFOX_HOME = home;
  try {
    return fn();
  } finally {
    if (original === undefined) delete process.env.CLAUDE_FIREFOX_HOME;
    else process.env.CLAUDE_FIREFOX_HOME = original;
  }
}

const windowsOnly = process.platform === "win32" ? false : "lock probing is Windows-only";

test("a fresh profile is chosen", () => {
  const root = tempRoot();
  assert.equal(chooseProfile({ profile: profileDir(root) }), path.join(root, "profile"));
});

test("a stale lock does not block the profile", { skip: windowsOnly }, () => {
  const root = tempRoot();
  const dir = profileDir(root);
  writeLock(dir);
  assert.equal(profileBusy(dir), false);
  assert.equal(fs.existsSync(path.join(dir, "parent.lock")), false);
});

test("a live browser recorded by PID keeps the profile busy", () => {
  const root = tempRoot();
  const dir = profileDir(root);
  fakeEndpoint(dir, 424242);
  assert.equal(profileBusy(dir, (pid) => pid === 424242), true);
});

test("a dead browser PID is reclaimed, endpoint and lock included", { skip: windowsOnly }, () => {
  const root = tempRoot();
  const dir = profileDir(root);
  fakeEndpoint(dir, 424242);
  writeLock(dir);
  assert.equal(profileBusy(dir, () => false), false);
  assert.equal(fs.existsSync(endpointFile(dir)), false);
  assert.equal(fs.existsSync(path.join(dir, "parent.lock")), false);
});

test("a busy default profile sends the session to profile-2", () => {
  const root = tempRoot();
  fakeEndpoint(profileDir(root, 1), 111);
  const chosen = withHome(root, () => chooseProfile({ isAlive: () => true, max: 3 }));
  assert.equal(chosen, path.join(root, "profile-2"));
});

test("an explicit busy profile is an error, not a second window", () => {
  const root = tempRoot();
  const dir = profileDir(root);
  fakeEndpoint(dir, 111);
  assert.throws(() => chooseProfile({ profile: dir, isAlive: () => true }), /already in use/);
});

test("running out of profiles is reported instead of hanging", () => {
  const root = tempRoot();
  for (let index = 1; index <= 2; index += 1) fakeEndpoint(profileDir(root, index), 100 + index);
  assert.throws(
    () => withHome(root, () => chooseProfile({ isAlive: () => true, max: 2 })),
    /All 2 browser profiles are in use/,
  );
});

test("clearEndpoint is idempotent", () => {
  const root = tempRoot();
  const dir = profileDir(root);
  clearEndpoint(dir);
  clearEndpoint(dir);
  assert.equal(fs.existsSync(endpointFile(dir)), false);
});

const linuxOnly = process.platform === "linux" ? false : "Firefox's lock symlink is Linux-only";

test("a lock symlink owned by a live pid keeps the profile busy", { skip: linuxOnly }, () => {
  const dir = profileDir(tempRoot());
  fs.symlinkSync("127.0.0.1:+4242", path.join(dir, "lock"));
  assert.equal(profileBusy(dir, (pid) => pid === 4242), true);
});

test("a lock symlink owned by a dead pid is cleared as stale", { skip: linuxOnly }, () => {
  const dir = profileDir(tempRoot());
  fs.symlinkSync("127.0.0.1:+4242", path.join(dir, "lock"));
  assert.equal(profileBusy(dir, () => false), false);
  assert.equal(fs.existsSync(path.join(dir, "lock")) || fs.lstatSync(path.join(dir, "lock"), { throwIfNoEntry: false }) !== undefined, false);
});
