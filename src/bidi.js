// Minimal WebDriver BiDi client. Node 22+ ships a global WebSocket, so this has no deps.

export class BidiError extends Error {}

const CONNECT_TIMEOUT_MS = 20_000;
const CALL_TIMEOUT_MS = 60_000;

export class BidiClient {
  #ws;
  #nextId = 1;
  #pending = new Map();
  #listeners = new Map();
  #closed = false;

  sessionId = null;
  capabilities = null;

  static async open(url, { timeoutMs = CONNECT_TIMEOUT_MS } = {}) {
    const client = new BidiClient();
    await client.#connect(url, timeoutMs);
    return client;
  }

  get closed() {
    return this.#closed;
  }

  async #connect(url, timeoutMs = CONNECT_TIMEOUT_MS) {
    const ws = new WebSocket(url);
    this.#ws = ws;

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new BidiError(`Timed out connecting to ${url}`)), timeoutMs);
      ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new BidiError(`Cannot connect to ${url}. Is the Firefox remote agent listening?`));
      }, { once: true });
    });

    ws.addEventListener("message", (ev) => this.#onMessage(ev));
    ws.addEventListener("close", () => this.#onClose());

    const session = await this.send("session.new", { capabilities: {} });
    this.sessionId = session.sessionId;
    this.capabilities = session.capabilities;
    return session;
  }

  #onMessage(ev) {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.id !== undefined) {
      const pending = this.#pending.get(msg.id);
      if (!pending) return;
      this.#pending.delete(msg.id);
      if (msg.type === "error") pending.reject(new BidiError(`${msg.error}: ${msg.message}`));
      else pending.resolve(msg.result ?? {});
      return;
    }
    if (msg.type === "event") {
      for (const listener of this.#listeners.get(msg.method) ?? []) listener(msg.params);
    }
  }

  #onClose() {
    this.#closed = true;
    for (const pending of this.#pending.values()) pending.reject(new BidiError("The BiDi connection closed"));
    this.#pending.clear();
  }

  send(method, params = {}, { timeoutMs = CALL_TIMEOUT_MS } = {}) {
    if (this.#closed) return Promise.reject(new BidiError("The BiDi session is closed"));
    const id = this.#nextId++;
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new BidiError(`${method} timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      this.#pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
    });
    this.#ws.send(JSON.stringify({ id, method, params }));
    return promise;
  }

  on(method, listener) {
    const list = this.#listeners.get(method) ?? [];
    list.push(listener);
    this.#listeners.set(method, list);
    return () => this.#listeners.set(method, (this.#listeners.get(method) ?? []).filter((l) => l !== listener));
  }

  async end() {
    try {
      await this.send("session.end", {});
    } catch {
      // Already gone.
    }
    this.#closed = true;
    try {
      this.#ws.close();
    } catch {}
  }
}
