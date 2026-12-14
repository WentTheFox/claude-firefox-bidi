import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { Browser, resolveUploadFiles } from "../src/browser.js";

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "bidi-files-"));
}

function fakeBrowser(downloadsFolder) {
  const calls = [];
  const client = {
    async send(method, params) {
      calls.push({ method, params });
      return {};
    },
  };
  return { browser: new Browser(client, { downloadsFolder }), calls };
}

test("upload paths resolve relative to the working directory and keep order", () => {
  const dir = tempDir();
  try {
    const first = path.join(dir, "one.txt");
    const second = path.join(dir, "two.txt");
    fs.writeFileSync(first, "1");
    fs.writeFileSync(second, "2");
    const relative = path.relative(process.cwd(), first);
    assert.deepEqual(resolveUploadFiles([relative, second]), [path.resolve(first), path.resolve(second)]);
    assert.deepEqual(resolveUploadFiles(first), [path.resolve(first)]);
    assert.deepEqual(resolveUploadFiles([]), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("upload paths fail clearly when missing, directories or empty", () => {
  const dir = tempDir();
  try {
    assert.throws(() => resolveUploadFiles(undefined), /needs files/);
    assert.throws(() => resolveUploadFiles([""]), /empty file path/);
    assert.throws(() => resolveUploadFiles(["definitely-not-here-12345"]), /does not exist/);
    assert.throws(() => resolveUploadFiles([dir]), /Not a file/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("download behavior defaults to allowed in the profile downloads folder", async () => {
  const dir = tempDir();
  try {
    const profileDownloads = path.join(dir, "downloads");
    const { browser, calls } = fakeBrowser(profileDownloads);

    const status = await browser.setDownloadBehavior({ mode: "allowed" });
    assert.deepEqual(status, { mode: "allowed", folder: profileDownloads, defaultFolder: profileDownloads });
    assert.equal(fs.existsSync(profileDownloads), true);
    assert.deepEqual(calls, [{
      method: "browser.setDownloadBehavior",
      params: { downloadBehavior: { type: "allowed", destinationFolder: profileDownloads } },
    }]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("download behavior can use another folder, deny, reset, and report status", async () => {
  const dir = tempDir();
  try {
    const profileDownloads = path.join(dir, "downloads");
    const custom = path.join(dir, "custom");
    const { browser, calls } = fakeBrowser(profileDownloads);

    assert.deepEqual(browser.downloadStatus(), { mode: "default", folder: null, defaultFolder: profileDownloads });

    await browser.setDownloadBehavior({ mode: "allowed", folder: custom });
    assert.equal(fs.existsSync(custom), true);
    assert.deepEqual(calls.at(-1).params, { downloadBehavior: { type: "allowed", destinationFolder: custom } });

    assert.deepEqual(await browser.setDownloadBehavior({ mode: "denied" }), {
      mode: "denied",
      folder: null,
      defaultFolder: profileDownloads,
    });
    assert.deepEqual(calls.at(-1).params, { downloadBehavior: { type: "denied" } });

    assert.deepEqual(await browser.setDownloadBehavior({ mode: "default" }), {
      mode: "default",
      folder: null,
      defaultFolder: profileDownloads,
    });
    assert.deepEqual(calls.at(-1).params, { downloadBehavior: null });

    await assert.rejects(() => browser.setDownloadBehavior({ mode: "sometimes" }), /Unknown download mode/);
    await assert.rejects(() => browser.setDownloadBehavior({ mode: "denied", folder: custom }), /only accepts folder/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed download command is recorded in status", async () => {
  const dir = tempDir();
  try {
    const client = {
      async send() {
        throw new Error("unknown command: browser.setDownloadBehavior");
      },
    };
    const browser = new Browser(client, { downloadsFolder: null });
    await assert.rejects(
      () => browser.setDownloadBehavior({ mode: "allowed", folder: dir }),
      /unknown command/,
    );
    assert.match(browser.downloadStatus().error, /unknown command/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
