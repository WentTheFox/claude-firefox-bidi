import assert from "node:assert/strict";
import test from "node:test";

import { Browser } from "../src/browser.js";
import { describeProcess, findUserFirefox, isOurs, relaunchArgs, splitCommandLine, topLevelOnly } from "../src/firefox-process.js";
import { dialogText, realBrowserEndpoint, relaunchDialogText, requestRealBrowserAccess } from "../src/real.js";

const allow = async () => ({ allowed: true });
const up = async () => true;
const none = async () => [];

test("the endpoint is always loopback and only the port is caller-controlled", () => {
  assert.equal(realBrowserEndpoint(), "ws://127.0.0.1:9222/session");
  assert.equal(realBrowserEndpoint(6000), "ws://127.0.0.1:6000/session");
  for (const bad of [0, 70000, 1.5, "evil.example", NaN]) assert.throws(() => realBrowserEndpoint(bad));
});

test("access is granted only after an explicit yes", async () => {
  const shown = [];
  const result = await requestRealBrowserAccess({
    port: 9333,
    listening: up, find: none,
    confirm: async (text) => (shown.push(text), { allowed: true }),
  });
  assert.equal(result.wsUrl, "ws://127.0.0.1:9333/session");
  assert.deepEqual(shown, [dialogText(9333)]);
});

test("a decline, a timeout or a malformed answer all refuse", async () => {
  for (const verdict of [{ allowed: false }, undefined, null, {}, { allowed: "yes" }, { allowed: 1 }]) {
    await assert.rejects(
      requestRealBrowserAccess({ listening: up, find: none, confirm: async () => verdict }),
      /declined/,
    );
  }
});

test("with no way to show a dialog it fails closed", async () => {
  await assert.rejects(
    requestRealBrowserAccess({
      listening: up, find: none,
      confirm: async () => ({ allowed: false, unavailable: true, reason: "no dialog tool" }),
    }),
    /Cannot ask the user/,
  );
});

const proc = (cmd, pid = 100) => describeProcess({ pid, args: splitCommandLine(cmd) });
const FF = String.raw`"C:\Program Files\Mozilla Firefox\firefox.exe"`;
const OURS = String.raw`C:\Users\a\AppData\Local\claude-firefox-bidi`;

test("process detection tells main from content processes and reads the flags", () => {
  assert.equal(proc(`${FF} -contentproc -isForBrowser`).isChild, true);
  const plain = proc(FF);
  assert.deepEqual([plain.isChild, plain.debugging, plain.debugPort], [false, false, null]);
  const debug = proc(`${FF} -remote-debugging-port 9333`);
  assert.deepEqual([debug.debugging, debug.debugPort], [true, 9333]);
  assert.equal(proc(`${FF} --remote-debugging-port=9444`).debugPort, 9444);
  assert.equal(proc(`${FF} -remote-debugging-port 0`).debugPort, null);
});

test("our own dedicated browser is never mistaken for the user's", () => {
  const ours = proc(`${FF} -no-remote -profile "${OURS}\\profile" -remote-debugging-port 0`);
  assert.equal(isOurs(ours, OURS), true);
  assert.equal(isOurs(proc(FF), OURS), false);
});

test("a relaunch keeps profile selection and drops everything else", () => {
  const dir = String.raw`D:\My Profiles\x`;
  const running = proc(`${FF} -osint -url "https://example.com/" -profile "${dir}" -new-tab`);
  assert.deepEqual(relaunchArgs(running, 9222), ["-profile", dir, "-remote-debugging-port", "9222"]);
  assert.deepEqual(relaunchArgs(null, 9222), ["-remote-debugging-port", "9222"]);
});

function relaunchHarness({ running = proc(FF, 31544), verdict = { allowed: true }, exits = true } = {}) {
  const events = [];
  return {
    events,
    options: {
      listening: async () => false,
      find: async () => (running ? [running] : []),
      confirm: async (text) => (events.push(["confirm", text.title]), verdict),
      quit: async (p) => events.push(["quit", p.pid]),
      waitExit: async (p) => (events.push(["wait", p.pid]), exits),
      start: async (exe, args) => events.push(["start", args]),
      findExe: () => "firefox",
    },
  };
}

test("a Firefox without debugging is closed gracefully and restarted, only after consent", async () => {
  const h = relaunchHarness();
  const result = await requestRealBrowserAccess(h.options);
  assert.deepEqual(h.events.map((e) => e[0]), ["confirm", "quit", "wait", "start"]);
  assert.match(h.events[0][1], /restart your real Firefox/);
  assert.deepEqual(h.events[3][1], ["-remote-debugging-port", "9222"]);
  assert.deepEqual([result.relaunched, result.hadRunning], [true, true]);
});

test("declining the restart touches nothing", async () => {
  const h = relaunchHarness({ verdict: { allowed: false } });
  await assert.rejects(requestRealBrowserAccess(h.options), /declined/);
  assert.deepEqual(h.events.map((e) => e[0]), ["confirm"]);
});

test("a Firefox that will not close is reported, not forced, and not restarted", async () => {
  const h = relaunchHarness({ exits: false });
  await assert.rejects(requestRealBrowserAccess(h.options), /did not close/);
  assert.deepEqual(h.events.map((e) => e[0]), ["confirm", "quit", "wait"]);
});

test("no Firefox running means start one, with no quit", async () => {
  const h = relaunchHarness({ running: null });
  const result = await requestRealBrowserAccess(h.options);
  assert.deepEqual(h.events.map((e) => e[0]), ["confirm", "start"]);
  assert.equal(result.hadRunning, false);
  assert.match(relaunchDialogText(9222, null).message, /not running/);
});

test("a Firefox already listening gets the plain attach dialog, not a restart", async () => {
  const h = relaunchHarness({ running: proc(`${FF} -remote-debugging-port 9333`) });
  h.options.listening = async (port) => port === 9333;
  const result = await requestRealBrowserAccess(h.options);
  assert.equal(result.wsUrl, "ws://127.0.0.1:9333/session");
  assert.deepEqual(h.events.map((e) => e[0]), ["confirm"]);
  assert.match(h.events[0][1], /control your real Firefox/);
});

test("two separate Firefox instances are refused rather than guessed between", async () => {
  const h = relaunchHarness();
  h.options.find = async () => [proc(FF, 1), proc(FF, 2)];
  await assert.rejects(requestRealBrowserAccess(h.options), /Several separate/);
  assert.deepEqual(h.events, []);
});

test("the dialog text carries no agent-supplied content", () => {
  const { title, message } = dialogText(9222);
  assert.match(title, /real Firefox/);
  assert.match(message, /127\.0\.0\.1:9222/);
});

function fakeClient(existing = ["user-tab-1", "user-tab-2"]) {
  const contexts = new Set(existing);
  const calls = [];
  let next = 1;
  return {
    calls,
    async send(method, params) {
      calls.push([method, params]);
      if (method === "browsingContext.getTree") return { contexts: [...contexts].map((context) => ({ context, url: "about:blank" })) };
      if (method === "browsingContext.create") {
        const context = `agent-tab-${next++}`;
        contexts.add(context);
        return { context };
      }
      if (method === "browsingContext.navigate") return { url: params.url };
      if (method === "browsingContext.close") contexts.delete(params.context);
      return {};
    },
  };
}

test("in real-browser mode the user's own tabs are invisible and untouchable", async () => {
  const client = fakeClient();
  const browser = new Browser(client, { ownedTabsOnly: true });
  assert.equal(browser.ownedTabsOnly, true);
  assert.deepEqual(await browser.listTabs(), []);

  // Driving a page without a tab of our own opens one; it never adopts tabs[0].
  await browser.navigate("example.com");
  const tabs = await browser.listTabs();
  assert.equal(tabs.length, 1);
  assert.match(tabs[0].id, /^agent-tab-/);
  const navigated = client.calls.find(([m]) => m === "browsingContext.navigate");
  assert.match(navigated[1].context, /^agent-tab-/);

  await assert.rejects(browser.closeTab("user-tab-1"), /not one this session opened/);
  await browser.closeTab(tabs[0].id);
  assert.equal(client.calls.filter(([m]) => m === "browsingContext.close").length, 1);
});

test("the dedicated browser still sees and adopts every tab", async () => {
  const browser = new Browser(fakeClient(["only-tab"]));
  assert.equal(browser.ownedTabsOnly, false);
  assert.equal((await browser.listTabs()).length, 1);
  assert.equal(await browser.ensureTab(), "only-tab");
});

test("a launcher process under the real Firefox does not count as a second instance", async () => {
  const flagged = `${FF} -remote-debugging-port 9222`;
  const listed = [
    { pid: 2584, ppid: 26552, args: splitCommandLine(flagged) },
    { pid: 22308, ppid: 2584, args: splitCommandLine(flagged) },
    { pid: 5000, ppid: 2584, args: splitCommandLine(`${FF} -contentproc -isForBrowser`) },
  ];
  const found = await findUserFirefox(async () => listed);
  assert.deepEqual(found.map((p) => p.pid), [2584]);
  // Two unrelated Firefoxes are still two.
  assert.equal(topLevelOnly([proc(FF, 1), proc(FF, 2)]).length, 2);
});
