import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeStartupPrefs } from "../src/launch.js";

test("startup prefs set an about:blank homepage and keep user prefs across rewrites", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cfb-prefs-"));
  fs.writeFileSync(path.join(dir, "user.js"), 'user_pref("my.pref", 1);\n');
  writeStartupPrefs(dir);
  writeStartupPrefs(dir);
  const text = fs.readFileSync(path.join(dir, "user.js"), "utf8");
  assert.match(text, /user_pref\("browser.startup.homepage", "about:blank"\);/);
  assert.match(text, /user_pref\("my.pref", 1\);/);
  assert.equal(text.split(">>> claude-firefox-bidi").length, 2);
  fs.rmSync(dir, { recursive: true });
});
