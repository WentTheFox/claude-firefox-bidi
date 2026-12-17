import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const text = (value) => ({ type: "text", text: String(value) });
const json = (value) => text(JSON.stringify(value, null, 2));

// Tools that would change the user's real browser beyond the tabs we opened.
const REAL_BLOCKED = new Set(["extension_install", "extension_uninstall", "set_download_behavior"]);

const CLOSE_HINT = "When you have finished using the browser, call browser_close so the Firefox window does not stay open.";

export const TOOLS = [
  {
    name: "browser_close",
    description: "Close the Firefox window and release its profile. Call this when you are done with browser work; the next browser tool call starts a fresh browser.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "use_real_browser",
    description: "ONLY call this when the user has explicitly asked you to use their real, everyday Firefox (their logged-in sessions). Never use it by default, never as a fallback when the normal browser fails or a site needs a login, and never because it seems more convenient. Every call pops a native confirmation dialog the user must accept; if they decline, stop and carry on with the dedicated browser without asking again. If their Firefox is not running with remote debugging (default port 9222), the same dialog asks to close and restart it with it; never close, start or restart their Firefox any other way. Once attached it opens its own tab and ignores their other tabs. Afterwards the normal browser tools act on that real browser until browser_close, which only detaches and leaves their Firefox running. Extension tools are disabled in this mode.",
    inputSchema: {
      type: "object",
      properties: { port: { type: "number", description: "Remote debugging port of the user's Firefox. Defaults to 9222. Only set it if the user gave you a port." } },
    },
  },
  {
    name: "tabs_context",
    description: "List the tabs in the Firefox instance this server drives. Returns each tab id and URL, and marks the tab that other tools operate on by default.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "tabs_create",
    description: "Open a new tab, optionally at a URL, and make it the active tab for later calls.",
    inputSchema: {
      type: "object",
      properties: { url: { type: "string", description: "URL to open. Bare hostnames get https://." } },
    },
  },
  {
    name: "tabs_close",
    description: "Close a tab by id (see tabs_context).",
    inputSchema: {
      type: "object",
      properties: { tabId: { type: "string", description: "Tab id from tabs_context." } },
      required: ["tabId"],
    },
  },
  {
    name: "navigate",
    description: "Load a URL in the active tab and wait for the load to finish. Returns the final URL.",
    inputSchema: {
      type: "object",
      properties: { url: { type: "string", description: "URL to load. Bare hostnames get https://." } },
      required: ["url"],
    },
  },
  {
    name: "resize_viewport",
    description: "Set the active tab's viewport size in CSS pixels (like devtools responsive mode), e.g. 390x844 to check a mobile layout. Optionally set devicePixelRatio. Call with no width/height to restore the normal size. Applies per tab and lasts until reset or the tab closes.",
    inputSchema: {
      type: "object",
      properties: {
        width: { type: "number", description: "Viewport width in CSS pixels." },
        height: { type: "number", description: "Viewport height in CSS pixels." },
        devicePixelRatio: { type: "number", description: "Device pixel ratio override, e.g. 2 or 3." },
      },
    },
  },
  {
    name: "screenshot",
    description: "Capture the active tab as a PNG. By default only the visible viewport; set fullPage to capture the whole scrollable page. Take a viewport shot before clicking by coordinate; coordinates are CSS pixels within the viewport.",
    inputSchema: {
      type: "object",
      properties: { fullPage: { type: "boolean", description: "Capture the entire scrollable page instead of just the viewport." } },
    },
  },
  {
    name: "read_page",
    description: 'Return a text outline of the page: roles, accessible names and a ref (e.g. "ref_12") for each interactive element. Pass a ref to click instead of guessing coordinates. Password and card fields have their values hidden.',
    inputSchema: {
      type: "object",
      properties: {
        maxDepth: { type: "number", description: "Maximum tree depth (default 12).", minimum: 1 },
        interactiveOnly: { type: "boolean", description: "Only list visible interactive controls." },
      },
    },
  },
  {
    name: "get_page_text",
    description: "Return the page's readable text, preferring main/article content. Cheaper than a screenshot for long pages.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "click",
    description: "Click with a real mouse event (trusted by the page). Give either a ref from read_page, or x and y in CSS pixels. Reports whether the click navigated and where to.",
    inputSchema: {
      type: "object",
      properties: {
        ref: { type: "string", description: 'Element ref from read_page, e.g. "ref_7".' },
        x: { type: "number" },
        y: { type: "number" },
      },
    },
  },
  {
    name: "type",
    description: "Type text with real keystrokes into whatever is focused. Click a field first. Use \\n for Enter.",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string", description: "Text to type." } },
      required: ["text"],
    },
  },
  {
    name: "press_key",
    description: 'Press one key or chord, e.g. "Enter", "Tab", "Escape", "ctrl+a", "shift+Tab", "PageDown".',
    inputSchema: {
      type: "object",
      properties: { key: { type: "string", description: "Key or chord to press." } },
      required: ["key"],
    },
  },
  {
    name: "file_upload",
    description: "Set the files of an <input type=\"file\"> without opening the native file picker. Give a ref from read_page, or a CSS selector when the input is hidden behind a styled button. Files are local paths on the machine running Firefox; the page receives normal input and change events. Pass an empty files array to clear the selection.",
    inputSchema: {
      type: "object",
      properties: {
        ref: { type: "string", description: 'File input ref from read_page, e.g. "ref_7".' },
        selector: { type: "string", description: 'CSS selector for the file input, e.g. "input[type=file]". Use instead of ref for hidden inputs.' },
        files: {
          type: "array",
          items: { type: "string" },
          description: "Local file paths to attach, or [] to clear the selection. Relative paths resolve against the server's working directory.",
        },
      },
      required: ["files"],
    },
  },
  {
    name: "set_download_behavior",
    description: "Control where downloads are saved and whether Firefox's native save dialog appears. By default downloads are allowed into the profile's downloads folder with no dialog. Call with no arguments to inspect the current setting. mode \"allowed\" saves to folder without a dialog, \"denied\" blocks downloads, and \"default\" restores Firefox's own behavior (which may prompt).",
    inputSchema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["allowed", "denied", "default"],
          description: 'Download handling: "allowed", "denied" or "default".',
        },
        folder: {
          type: "string",
          description: 'Destination directory for mode "allowed". Defaults to the profile downloads folder. Relative paths resolve against the server\'s working directory.',
        },
      },
    },
  },
  {
    name: "evaluate",
    description: "Evaluate a JavaScript expression in the page and return its value as JSON. Runs in the page's own context, so it sees the page's globals.",
    inputSchema: {
      type: "object",
      properties: { expression: { type: "string", description: "JavaScript expression to evaluate." } },
      required: ["expression"],
    },
  },
  {
    name: "extension_install",
    description: "Install a temporary extension into the Firefox instance this server drives: an unpacked directory or an .xpi/.zip archive. Like about:debugging, it disappears when Firefox closes. Returns the extension id.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to the unpacked extension directory or to an .xpi/.zip archive. Relative paths resolve against the server's working directory.",
        },
        type: {
          type: "string",
          enum: ["path", "archive"],
          description: "Force the path interpretation. By default a directory is installed as an unpacked extension and an .xpi/.zip as an archive.",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "extension_uninstall",
    description: "Uninstall an extension from the Firefox instance this server drives, by the id returned from extension_install.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "Extension id returned by extension_install." } },
      required: ["id"],
    },
  },
];

export function createServer({ getBrowser, closeBrowser, attachRealBrowser }) {
  const server = new Server(
    { name: "claude-firefox-bidi", version: "0.1.0" },
    { capabilities: { tools: {} }, instructions: CLOSE_HINT + " Tool calls start a dedicated, separate browser automatically if needed. The user's real Firefox is off limits unless the user explicitly asks for it, and then only via use_real_browser." },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const result = await handleCall(params);
    if (!result.isError && params.name !== "browser_close") result.content.push(text(`(${CLOSE_HINT})`));
    return result;
  });

  const handleCall = async (params) => {
    const args = params.arguments ?? {};
    try {
      if (params.name === "browser_close") {
        const closed = await closeBrowser();
        if (closed === "detached") return { content: [text("Detached from the user's real Firefox. It was left running.")] };
        return { content: [text(closed ? "Browser closed." : "No browser was running.")] };
      }
      if (params.name === "use_real_browser") {
        if (!attachRealBrowser) throw new Error("Attaching to the real browser is not available in this server.");
        const result = await attachRealBrowser({ port: args.port });
        return {
          content: [text(
            `Attached to the user's real Firefox${result.version ? ` ${result.version}` : ""} in a new tab of its own. ` +
              "The user's other tabs are hidden from you and will not be touched. Call browser_close when done.",
          )],
        };
      }
      // Started on first use, not when the MCP server starts: a browser window
      // appearing because a session merely began is a bug, not a feature.
      const browser = await getBrowser();
      if (browser.ownedTabsOnly && REAL_BLOCKED.has(params.name) && !(params.name === "set_download_behavior" && args.mode === undefined && args.folder === undefined)) {
        throw new Error(`${params.name} is disabled while attached to the user's real Firefox.`);
      }
      switch (params.name) {
        case "tabs_context":
          return { content: [json(await browser.listTabs())] };
        case "tabs_create": {
          const id = await browser.createTab(args.url);
          return { content: [text(`Opened tab ${id}${args.url ? ` at ${args.url}` : ""}`)] };
        }
        case "tabs_close":
          await browser.closeTab(args.tabId);
          return { content: [text(`Closed tab ${args.tabId}`)] };
        case "navigate":
          return { content: [text(`At ${await browser.navigate(args.url)}`)] };
        case "resize_viewport": {
          const size = await browser.setViewport(args);
          return { content: [text(size ? `Viewport set to ${size.width}x${size.height}` : "Viewport override removed")] };
        }
        case "screenshot": {
          const shot = await browser.screenshot({ fullPage: args.fullPage === true });
          return {
            content: [
              text(`${args.fullPage === true ? "Full-page screenshot" : "Screenshot"} of ${shot.url} (PNG)`),
              { type: "image", data: shot.data, mimeType: "image/png" },
            ],
          };
        }
        case "read_page":
          return { content: [text(await browser.readPage({
            maxDepth: args.maxDepth,
            interactiveOnly: args.interactiveOnly,
          }))] };
        case "get_page_text": {
          const page = await browser.getPageText();
          return { content: [text(`Title: ${page.title}\nURL: ${page.url}\n---\n${page.text}`)] };
        }
        case "click": {
          const result = await browser.click({ ref: args.ref, x: args.x, y: args.y });
          const where = result.navigated ? `Navigated to ${result.url}` : `Still on ${result.url}`;
          return { content: [text(`Clicked. ${where}`)] };
        }
        case "type": {
          const result = await browser.typeText(args.text);
          return { content: [text(`Typed ${result.typed} key(s)`)] };
        }
        case "press_key":
          await browser.pressKey(args.key);
          return { content: [text(`Pressed ${args.key}`)] };
        case "file_upload": {
          const result = await browser.setFiles({ ref: args.ref, selector: args.selector, files: args.files });
          return { content: [json({ ref: args.ref ?? null, selector: args.selector ?? null, ...result })] };
        }
        case "set_download_behavior": {
          const hasOptions = args.mode !== undefined || args.folder !== undefined;
          if (!hasOptions) return { content: [json(browser.downloadStatus())] };
          const status = await browser.setDownloadBehavior({
            mode: args.mode ?? "allowed",
            folder: args.folder,
          });
          return { content: [json(status)] };
        }
        case "evaluate": {
          const value = await browser.evaluate(args.expression);
          return { content: [text(value === undefined ? "undefined" : JSON.stringify(value, null, 2))] };
        }
        case "extension_install": {
          const result = await browser.installExtension(args.path, { type: args.type });
          return { content: [json({ installed: result.id, type: result.type, path: result.path })] };
        }
        case "extension_uninstall": {
          const result = await browser.uninstallExtension(args.id);
          return { content: [text(`Uninstalled ${result.id}`)] };
        }
        default:
          throw new Error(`Unknown tool: ${params.name}`);
      }
    } catch (err) {
      return { content: [text(err?.message ?? String(err))], isError: true };
    }
  };

  return server;
}

export async function runMcp({ getBrowser, closeBrowser, attachRealBrowser }) {
  const server = createServer({ getBrowser, closeBrowser, attachRealBrowser });
  await server.connect(new StdioServerTransport());
  return server;
}
