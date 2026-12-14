// Functions in this file are stringified with .toString() and evaluated inside a BiDi
// sandbox (an isolated world), so each one must be self-contained: no module scope.

/**
 * Walk the DOM and return a readable outline. Interactive elements get a stable ref
 * (`ref_1`, `ref_2`, …) that survives until the next buildTree call on that document.
 */
export function buildTree(maxDepth, interactiveOnly) {
  const refs = (globalThis.__claudeRefs ||= []);
  refs.length = 0;

  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "META", "LINK", "HEAD", "TITLE"]);
  const INTERACTIVE = new Set([
    "link", "button", "textbox", "combobox", "checkbox", "radio", "slider",
    "spinbutton", "searchbox", "tab", "menuitem", "option", "switch", "treeitem",
  ]);
  const LANDMARK = new Set([
    "heading", "main", "navigation", "form", "table", "list", "listitem", "image",
    "dialog", "article", "region", "banner", "contentinfo", "complementary",
  ]);

  const clean = (value, max) => {
    const text = String(value == null ? "" : value).replace(/\s+/g, " ").trim();
    return text.length > max ? text.slice(0, max) + "…" : text;
  };

  const isVisible = (el) => {
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    return el.getClientRects().length > 0;
  };

  const roleOf = (el) => {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit.trim().split(/\s+/)[0];
    const tag = el.tagName.toUpperCase();
    if (tag === "A") return el.hasAttribute("href") ? "link" : "generic";
    if (tag === "BUTTON") return "button";
    if (tag === "SELECT") return "combobox";
    if (tag === "TEXTAREA") return "textbox";
    if (tag === "INPUT") {
      const map = {
        checkbox: "checkbox", radio: "radio", submit: "button", button: "button",
        reset: "button", image: "button", file: "button", search: "searchbox",
        range: "slider", number: "spinbutton",
      };
      return map[el.type] || "textbox";
    }
    if (/^H[1-6]$/.test(tag)) return "heading";
    if (tag === "IMG") return "image";
    if (tag === "NAV") return "navigation";
    if (tag === "MAIN") return "main";
    if (tag === "FORM") return "form";
    if (tag === "TABLE") return "table";
    if (tag === "UL" || tag === "OL") return "list";
    if (tag === "LI") return "listitem";
    if (tag === "DIALOG") return "dialog";
    if (tag === "ARTICLE") return "article";
    if (tag === "SECTION") return "region";
    if (tag === "HEADER") return "banner";
    if (tag === "FOOTER") return "contentinfo";
    if (tag === "ASIDE") return "complementary";
    return "generic";
  };

  const nameOf = (el, role) => {
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const joined = labelledBy.split(/\s+/)
        .map((id) => (document.getElementById(id) || {}).textContent || "")
        .join(" ");
      const text = clean(joined, 100);
      if (text) return text;
    }
    const aria = clean(el.getAttribute("aria-label"), 100);
    if (aria) return aria;

    if (el.id) {
      const labels = document.querySelectorAll("label[for]");
      for (const label of labels) {
        if (label.htmlFor !== el.id) continue;
        const text = clean(label.textContent, 100);
        if (text) return text;
      }
    }
    const wrapping = el.closest("label");
    if (wrapping) {
      const text = clean(wrapping.textContent, 100);
      if (text) return text;
    }
    for (const attr of ["placeholder", "title", "alt"]) {
      const text = clean(el.getAttribute(attr), 100);
      if (text) return text;
    }
    if (role === "button" || role === "link" || role === "heading" || role === "option") {
      return clean(el.textContent, 100);
    }
    return "";
  };

  const isSensitive = (el) => {
    if (el.tagName.toUpperCase() !== "INPUT") return false;
    if (el.type === "password") return true;
    return /(?:current-password|new-password|one-time-code|cc-[a-z-]+)/i.test(el.getAttribute("autocomplete") || "");
  };

  const valueOf = (el) => {
    const tag = el.tagName.toUpperCase();
    const textual = tag === "TEXTAREA" ||
      (tag === "INPUT" && !["checkbox", "radio", "button", "submit", "reset", "image", "file", "hidden"].includes(el.type));
    if (!textual || !el.value) return null;
    return isSensitive(el) ? "(hidden)" : clean(el.value, 100);
  };

  const walk = (el, depth) => {
    if (depth > maxDepth) return;
    const tag = el.tagName.toUpperCase();
    if (SKIP.has(tag)) return;
    if (tag === "INPUT" && el.type === "hidden") return;

    const role = roleOf(el);
    const name = nameOf(el, role);
    const interactive = INTERACTIVE.has(role) || el.hasAttribute("onclick") || el.hasAttribute("tabindex");
    const include = interactive || name !== "" || LANDMARK.has(role) || role !== "generic";
    const visible = include ? isVisible(el) : true;

    if (include && visible && (!interactiveOnly || interactive)) {
      const ref = "ref_" + (refs.length + 1);
      refs.push(el);
      let line = "  ".repeat(depth) + role;
      if (name) line += ' "' + name + '"';
      if (interactive) line += " [" + ref + "]";
      const value = valueOf(el);
      if (value !== null) line += " = " + JSON.stringify(value);
      if (el.checked === true) line += " (checked)";
      if (el.disabled === true) line += " (disabled)";
      if (tag === "A" && typeof el.href === "string") line += " -> " + el.href;
      if (tag === "SELECT" && el.selectedOptions[0] && !isSensitive(el)) {
        line += " = " + JSON.stringify(clean(el.selectedOptions[0].textContent, 100));
      }
      (refs.lines ||= []).push(line);
    }

    for (const child of el.children) walk(child, include && visible ? depth + 1 : depth);
  };

  refs.lines = [];
  walk(document.body || document.documentElement, 0);
  return refs.lines.length ? refs.lines.join("\n") : "(no visible content)";
}

/** Scroll a ref into view and report its viewport centre, so a real pointer can land on it. */
export function elementCenter(index) {
  const refs = globalThis.__claudeRefs || [];
  const el = refs[index - 1];
  if (!el || !el.isConnected) return JSON.stringify({ error: "stale ref — call read_page again" });
  el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const rect = el.getBoundingClientRect();
  if (rect.width < 1 || rect.height < 1) {
    return JSON.stringify({ error: "element has no size (hidden?)" });
  }
  return JSON.stringify({
    x: rect.left + rect.width / 2,
    y: rect.top + rect.height / 2,
    tag: el.tagName.toLowerCase(),
  });
}

/** Return the element behind a ref, so BiDi can address it as a node reference. */
export function refElement(index) {
  const refs = globalThis.__claudeRefs || [];
  const el = refs[index - 1];
  return el && el.isConnected ? el : null;
}

/** Return the first element matching a CSS selector, e.g. a hidden file input. */
export function queryElement(selector) {
  return document.querySelector(selector);
}

/** Focus a ref (and select its contents) before sending trusted keystrokes. */
export function focusElement(index) {
  const refs = globalThis.__claudeRefs || [];
  const el = refs[index - 1];
  if (!el || !el.isConnected) return JSON.stringify({ error: "stale ref — call read_page again" });
  el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  el.focus();
  if (typeof el.select === "function") {
    try {
      el.select();
    } catch {}
  }
  return JSON.stringify({ ok: true, tag: el.tagName.toLowerCase() });
}

/** Readable text, preferring the page's main content region. */
export function pageText() {
  const main = document.querySelector("main, article, [role=main]") || document.body;
  const text = String(main.innerText || "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return JSON.stringify({ title: document.title, url: location.href, text });
}
