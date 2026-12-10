import fs from "node:fs";
import path from "node:path";
import { buildTree, elementCenter, focusElement, pageText } from "./page-functions.js";

const SANDBOX = "claude-firefox";

const EXTENSION_TYPES = {
  path: "path",
  dir: "path",
  directory: "path",
  archive: "archivePath",
  archivePath: "archivePath",
  xpi: "archivePath",
  zip: "archivePath",
};

// Firefox takes either an unpacked directory or an archive (xpi/zip). Work it
// out from the filesystem unless the caller forces the interpretation.
export function extensionDataFor(source, type) {
  const raw = String(source ?? "").trim();
  if (!raw) {
    throw new Error("extension_install needs a path to an unpacked extension directory or an .xpi/.zip archive.");
  }

  const resolved = path.resolve(raw);
  if (!fs.existsSync(resolved)) throw new Error(`Extension path does not exist: ${resolved}`);

  let kind = type ? EXTENSION_TYPES[String(type).toLowerCase()] : null;
  if (type && !kind) {
    throw new Error(`Unknown extension type "${type}". Use "path" for a directory or "archive" for an .xpi/.zip.`);
  }
  if (!kind) {
    kind = fs.statSync(resolved).isDirectory() ? "path" : /\.(xpi|zip)$/i.test(resolved) ? "archivePath" : "path";
  }

  return kind === "archivePath"
    ? { type: "archivePath", archivePath: resolved }
    : { type: "path", path: resolved };
}

// WebDriver "special key" code points. BiDi key actions accept these directly.
const KEYS = {
  enter: "\uE007", shift: "\uE008", control: "\uE009", ctrl: "\uE009", alt: "\uE00A",
  option: "\uE00A", meta: "\uE03D", cmd: "\uE03D", command: "\uE03D",
  backspace: "\uE003", tab: "\uE004", escape: "\uE00C", esc: "\uE00C",
  delete: "\uE017", left: "\uE013", arrowleft: "\uE013", up: "\uE014", arrowup: "\uE014",
  right: "\uE015", arrowright: "\uE015", down: "\uE016", arrowdown: "\uE016",
  home: "\uE011", end: "\uE010", pageup: "\uE00E", pagedown: "\uE00F", space: " ",
};
const MODIFIERS = new Set(["shift", "control", "ctrl", "alt", "option", "meta", "cmd", "command"]);
const SHIFTED = {
  "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8",
  "(": "9", ")": "0", "_": "-", "+": "=", "{": "[", "}": "]", "|": "\\", ":": ";",
  '"': "'", "<": ",", ">": ".", "?": "/", "~": "`",
};

export function remoteToJs(value) {
  if (value == null) return null;
  switch (value.type) {
    case "undefined": return undefined;
    case "null": return null;
    case "string":
    case "number":
    case "boolean":
    case "bigint":
      return value.value;
    case "array":
    case "set":
      return value.value.map(remoteToJs);
    case "map":
      return Object.fromEntries(value.value.map(([k, v]) => [String(remoteToJs(k)), remoteToJs(v)]));
    case "object":
      return Object.fromEntries(value.value.map(([k, v]) => [k, remoteToJs(v)]));
    default:
      return value.value ?? String(value.type);
  }
}

function charKey(char) {
  if (/[a-z0-9 ]/.test(char)) return { value: char, shift: false };
  if (/[A-Z]/.test(char)) return { value: char.toLowerCase(), shift: true };
  const base = SHIFTED[char];
  if (base) return { value: base, shift: true };
  return { value: char, shift: false };
}

const withScheme = (url) => (/^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`);

export class Browser {
  #client;
  #context = null;

  constructor(client) {
    this.#client = client;
  }

  get context() {
    if (!this.#context) throw new Error("No tab is open. Call tabs_create first.");
    return this.#context;
  }

  async close() {
    try {
      await this.#client.send("browser.close", {});
    } catch {}
  }

  async listTabs() {
    const { contexts } = await this.#client.send("browsingContext.getTree", { maxDepth: 0 });
    return contexts.map((ctx) => ({ id: ctx.context, url: ctx.url, current: ctx.context === this.#context }));
  }

  async createTab(url) {
    const { context } = await this.#client.send("browsingContext.create", { type: "tab" });
    this.#context = context;
    if (url) await this.navigate(url);
    return context;
  }

  async closeTab(context) {
    await this.#client.send("browsingContext.close", { context });
    if (context === this.#context) this.#context = null;
  }

  async ensureTab() {
    if (this.#context) return this.#context;
    const tabs = await this.listTabs();
    if (!tabs.length) return this.createTab();
    this.#context = tabs[0].id;
    return this.#context;
  }

  async navigate(url) {
    const context = await this.ensureTab();
    const result = await this.#client.send("browsingContext.navigate", {
      context,
      url: withScheme(url),
      wait: "complete",
    });
    return result.url ?? withScheme(url);
  }

  // Overrides the viewport of the active tab through BiDi (the same mechanism as
  // devtools responsive mode). With no width/height the override is removed.
  async setViewport({ width, height, devicePixelRatio } = {}) {
    const context = await this.ensureTab();
    const reset = width === undefined && height === undefined;
    if (!reset) {
      for (const [name, value] of [["width", width], ["height", height]]) {
        if (!Number.isInteger(value) || value < 1 || value > 10000) {
          throw new Error(`${name} must be an integer between 1 and 10000 (give both width and height, or neither to reset)`);
        }
      }
    }
    const params = { context, viewport: reset ? null : { width, height } };
    if (reset) params.devicePixelRatio = null;
    else if (devicePixelRatio !== undefined) params.devicePixelRatio = devicePixelRatio;
    await this.#client.send("browsingContext.setViewport", params);
    return reset ? null : { width, height };
  }

  async screenshot({ fullPage = false } = {}) {
    const context = await this.ensureTab();
    const { data } = await this.#client.send("browsingContext.captureScreenshot", {
      context,
      // "viewport" is the visible area; "document" is the whole scrollable page.
      origin: fullPage ? "document" : "viewport",
      format: { type: "image/png" },
    });
    const { contexts } = await this.#client.send("browsingContext.getTree", { maxDepth: 0 });
    const current = contexts.find((c) => c.context === context);
    return { data, url: current?.url ?? "" };
  }

  async #call(fn, args = []) {
    const result = await this.#client.send("script.callFunction", {
      functionDeclaration: fn.toString(),
      target: { context: this.context, sandbox: SANDBOX },
      arguments: args,
      awaitPromise: true,
      resultOwnership: "none",
    });
    return remoteToJs(result.result);
  }

  async readPage({ maxDepth = 12, interactiveOnly = false } = {}) {
    return this.#call(buildTree, [
      { type: "number", value: maxDepth },
      { type: "boolean", value: interactiveOnly },
    ]);
  }

  async getPageText() {
    return JSON.parse(await this.#call(pageText));
  }

  async evaluate(expression) {
    const result = await this.#client.send("script.evaluate", {
      expression: String(expression),
      target: { context: this.context },
      awaitPromise: true,
      resultOwnership: "none",
    });
    return remoteToJs(result.result);
  }

  // Installs a temporary add-on (the same kind about:debugging loads): Firefox
  // removes it when the browser closes. No signing is involved for a directory.
  async installExtension(source, { type } = {}) {
    const extensionData = extensionDataFor(source, type);
    const result = await this.#client.send("webExtension.install", { extensionData });
    return {
      id: result?.extension ?? result?.id ?? null,
      type: extensionData.type,
      path: extensionData.path ?? extensionData.archivePath,
    };
  }

  async uninstallExtension(id) {
    const extension = String(id ?? "").trim();
    if (!extension) throw new Error("extension_uninstall needs the id returned by extension_install.");
    await this.#client.send("webExtension.uninstall", { extension });
    return { id: extension };
  }

  async #pointer(x, y) {
    await this.#client.send("input.performActions", {
      context: this.context,
      actions: [{
        type: "pointer",
        id: "mouse",
        parameters: { pointerType: "mouse" },
        actions: [
          { type: "pointerMove", x, y, origin: "viewport" },
          { type: "pointerDown", button: 0 },
          { type: "pointerUp", button: 0 },
        ],
      }],
    });
  }

  async click({ x, y, ref }) {
    let point;
    if (ref) {
      const index = Number(String(ref).replace(/^ref_/, ""));
      if (!Number.isInteger(index) || index < 1) throw new Error(`Invalid ref "${ref}" (expected ref_1, ref_2, …)`);
      point = JSON.parse(await this.#call(elementCenter, [{ type: "number", value: index }]));
      if (point.error) throw new Error(point.error);
    } else if (x != null && y != null) {
      point = { x: Number(x), y: Number(y) };
    } else {
      throw new Error("click needs either ref or x and y");
    }

    const before = await this.#url();
    const loaded = this.#waitForLoad(4000);
    await this.#pointer(point.x, point.y);
    const navigated = await loaded;
    const after = await this.#url();
    return {
      clickedAt: point,
      navigated,
      url: after,
      changed: before !== after,
    };
  }

  async typeText(text) {
    const actions = [];
    for (const char of String(text)) {
      if (char === "\n") {
        actions.push({ type: "keyDown", value: KEYS.enter }, { type: "keyUp", value: KEYS.enter });
        continue;
      }
      const { value, shift } = charKey(char);
      if (shift) actions.push({ type: "keyDown", value: KEYS.shift });
      actions.push({ type: "keyDown", value }, { type: "keyUp", value });
      if (shift) actions.push({ type: "keyUp", value: KEYS.shift });
    }
    if (!actions.length) return { typed: 0 };
    await this.#client.send("input.performActions", {
      context: this.context,
      actions: [{ type: "key", id: "keyboard", actions }],
    });
    return { typed: actions.filter((a) => a.type === "keyDown" && a.value !== KEYS.shift).length };
  }

  async pressKey(spec) {
    const tokens = String(spec).trim().split("+").map((t) => t.trim()).filter(Boolean);
    if (!tokens.length) throw new Error("pressKey needs a key, e.g. Enter or ctrl+a");
    const keyName = tokens.pop().toLowerCase();
    const value = KEYS[keyName] ?? keyName;
    const modifiers = tokens.map((t) => t.toLowerCase());
    for (const mod of modifiers) {
      if (!MODIFIERS.has(mod)) throw new Error(`Unknown modifier "${mod}"`);
    }
    const actions = [];
    for (const mod of modifiers) actions.push({ type: "keyDown", value: KEYS[mod] });
    actions.push({ type: "keyDown", value }, { type: "keyUp", value });
    for (const mod of modifiers.reverse()) actions.push({ type: "keyUp", value: KEYS[mod] });
    const loaded = this.#waitForLoad(4000);
    await this.#client.send("input.performActions", {
      context: this.context,
      actions: [{ type: "key", id: "keyboard", actions }],
    });
    await loaded;
    return { pressed: spec };
  }

  async #url() {
    const { contexts } = await this.#client.send("browsingContext.getTree", { maxDepth: 0 });
    return contexts.find((c) => c.context === this.#context)?.url ?? "";
  }

  #waitForLoad(timeoutMs) {
    const context = this.#context;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        off();
        resolve(false);
      }, timeoutMs);
      const off = this.#client.on("browsingContext.load", (params) => {
        if (params.context !== context) return;
        clearTimeout(timer);
        off();
        resolve(true);
      });
    });
  }
}
