import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { extensionDataFor } from "../src/browser.js";

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "bidi-extension-"));
}

test("an unpacked directory installs as a path", () => {
  const dir = tempDir();
  try {
    assert.deepEqual(extensionDataFor(dir), { type: "path", path: path.resolve(dir) });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("xpi and zip archives install as archivePath", () => {
  const dir = tempDir();
  try {
    for (const name of ["addon.xpi", "addon.zip", "ADDON.XPI"]) {
      const file = path.join(dir, name);
      fs.writeFileSync(file, "not really an archive");
      assert.deepEqual(extensionDataFor(file), { type: "archivePath", archivePath: path.resolve(file) });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the explicit type wins over detection", () => {
  const dir = tempDir();
  try {
    const archive = path.join(dir, "bundle");
    fs.writeFileSync(archive, "no extension in the name");
    assert.deepEqual(extensionDataFor(archive, "archive"), {
      type: "archivePath",
      archivePath: path.resolve(archive),
    });

    const file = path.join(dir, "actually-a-folder.zip");
    fs.writeFileSync(file, "x");
    assert.deepEqual(extensionDataFor(file, "path"), { type: "path", path: path.resolve(file) });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("it resolves relative paths against the working directory", () => {
  const dir = tempDir();
  try {
    const data = extensionDataFor(path.relative(process.cwd(), dir));
    assert.equal(data.type, "path");
    assert.equal(data.path, path.resolve(dir));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("missing paths and unknown types fail with a useful message", () => {
  assert.throws(() => extensionDataFor(""), /needs a path/);
  assert.throws(() => extensionDataFor("definitely-not-here-12345"), /does not exist/);

  const dir = tempDir();
  try {
    assert.throws(() => extensionDataFor(dir, "tar"), /Unknown extension type/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
