// SPEC.md section 9, in a Chrome without a window, driven over its debugging protocol with
// Bun's WebSocket. Set CHROME to use another binary.
import { SQL } from "bun";
import {
  afterAll,
  afterEach,
  beforeAll,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { start } from "../src/main.ts";
import { DATABASE, database, newId, sleep, until } from "./helpers.ts";

const CHROME =
  process.env.CHROME ??
  (process.platform === "darwin"
    ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    : "google-chrome");

const admin = new SQL(DATABASE, { max: 2 });
setDefaultTimeout(60_000);
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0)) await undo();
});

let chrome: Awaited<ReturnType<typeof launch>>;
beforeAll(async () => {
  chrome = await launch();
});
afterAll(async () => {
  await chrome?.close();
  await admin.close();
});

/** A Chrome of its own, and the debugging protocol over one socket. */
async function launch() {
  const dir = mkdtempSync(join(tmpdir(), "same-page-chrome-"));
  const child = Bun.spawn(
    [
      CHROME,
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${dir}`,
      "--no-first-run",
      "--no-default-browser-check",
      // The runners of CI cannot give Chrome's sandbox what it asks for
      ...(process.env.CI ? ["--no-sandbox"] : []),
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "ignore"] },
  );
  const port = await until(
    "Chrome's debugging port",
    async () =>
      (
        await Bun.file(join(dir, "DevToolsActivePort"))
          .text()
          .catch(() => "")
      ).split("\n")[0],
    20_000,
  );
  const version = await fetch(`http://127.0.0.1:${port}/json/version`);
  const socket = new WebSocket((await version.json()).webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error("no connection to Chrome"));
  });
  let last = 0;
  const waiting = new Map<
    number,
    { resolve: (value: any) => void; reject: (error: Error) => void }
  >();
  const heard = new Map<string, (params: any) => void>();
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(String(data));
    heard.get(`${message.sessionId} ${message.method}`)?.(message.params);
    const asked = waiting.get(message.id);
    if (!asked) return;
    waiting.delete(message.id);
    if (message.error) asked.reject(new Error(message.error.message));
    else asked.resolve(message.result);
  };
  const send = <T = any>(
    method: string,
    params: object = {},
    sessionId?: string,
  ) =>
    new Promise<T>((resolve, reject) => {
      waiting.set(++last, { resolve, reject });
      socket.send(JSON.stringify({ id: last, method, params, sessionId }));
    });

  return {
    async close() {
      socket.close();
      child.kill("SIGKILL");
      await child.exited;
      rmSync(dir, { recursive: true, force: true });
    },

    /** A browser profile: storage and service workers of its own. */
    async profile() {
      const { browserContextId } = await send("Target.createBrowserContext");
      // Before the server stops: it waits for the requests of open tabs
      cleanup.unshift(() =>
        send("Target.disposeBrowserContext", { browserContextId }),
      );
      return {
        async tab(url: string) {
          const { targetId } = await send("Target.createTarget", {
            url: "about:blank",
            browserContextId,
          });
          const { sessionId } = await send("Target.attachToTarget", {
            targetId,
            flatten: true,
          });
          const call = (method: string, params: object = {}) =>
            send(method, params, sessionId);
          const next = (method: string) =>
            new Promise<any>((resolve) =>
              heard.set(`${sessionId} ${method}`, resolve),
            );
          await call("Network.enable");
          await call("Page.navigate", { url });
          const tab = page(call, next, () =>
            send("Target.closeTarget", { targetId }),
          );
          await tab.until("the page", "document.readyState === 'complete'");
          return tab;
        },
      };
    },
  };
}

type Call = (method: string, params?: object) => Promise<any>;

const KEYS = {
  Enter: { code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Escape: { code: "Escape", windowsVirtualKeyCode: 27 },
};

/** What a test does in a tab, as a person would. */
function page(
  call: Call,
  next: (method: string) => Promise<any>,
  close: () => Promise<unknown>,
) {
  async function evaluate<T>(expression: string): Promise<T> {
    const { result, exceptionDetails } = await call("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (exceptionDetails) {
      throw new Error(
        `${exceptionDetails.exception?.description ?? exceptionDetails.text} in ${expression}`,
      );
    }
    return result.value;
  }
  async function press(key: keyof typeof KEYS) {
    await call("Input.dispatchKeyEvent", {
      type: "keyDown",
      key,
      ...KEYS[key],
    });
    await call("Input.dispatchKeyEvent", { type: "keyUp", key, ...KEYS[key] });
  }
  /** Focuses the control with this role and name, found as assistive technology finds it. */
  async function focus(role: string, name: string) {
    const { root } = await call("DOM.getDocument", { depth: 0 });
    const { nodes } = await call("Accessibility.queryAXTree", {
      nodeId: root.nodeId,
      role,
      accessibleName: name,
    });
    const found = nodes.find((node: any) => !node.ignored);
    if (!found) throw new Error(`no ${role} named '${name}'`);
    await call("DOM.focus", { backendNodeId: found.backendDOMNodeId });
  }
  /** Where an element is on the screen, at a point given in fractions of its box. */
  const at = (element: string, x: number, y: number) =>
    evaluate<{ x: number; y: number }>(
      `(() => { const box = (${element}).getBoundingClientRect();
        return { x: box.left + box.width * ${x}, y: box.top + box.height * ${y} }; })()`,
    );

  return {
    evaluate,
    close,
    press,
    focus,
    /** Opens the dialog of the button with this name, from the keyboard. */
    async open(name: string) {
      await focus("button", name);
      await press("Enter");
      await this.until(
        `the dialog of ${name}`,
        "document.querySelector('dialog[open]')",
      );
    },
    /** Replaces the text of the field with this name. */
    async fill(name: string, text: string) {
      await focus("textbox", name);
      await evaluate("document.activeElement.select()");
      await call("Input.insertText", { text });
    },
    /** Picks an option of the menu with this name. Chrome's own menu takes the keyboard. */
    async choose(name: string, option: string) {
      await focus("combobox", name);
      await evaluate(`(() => {
        const menu = document.activeElement;
        menu.value = [...menu.options].find((one) => one.text === ${JSON.stringify(option)}).value;
      })()`);
    },
    /** The controls that assistive technology finds with no name. */
    async unlabeled() {
      const { nodes } = await call("Accessibility.getFullAXTree");
      return nodes
        .filter(
          (node: any) =>
            !node.ignored &&
            ["button", "textbox", "combobox", "link"].includes(
              node.role?.value,
            ) &&
            !node.name?.value,
        )
        .map((node: any) => node.role.value);
    },
    /** Drags with the mouse from one element to a point of another, as Chrome would. */
    async drag(from: string, to: string, x: number, y: number) {
      const start = await at(from, 0.5, 0.5);
      const end = await at(to, x, y);
      await call("Input.setInterceptDrags", { enabled: true });
      const dragged = next("Input.dragIntercepted");
      await call("Input.dispatchMouseEvent", { type: "mouseMoved", ...start });
      await call("Input.dispatchMouseEvent", {
        type: "mousePressed",
        ...start,
        button: "left",
        clickCount: 1,
      });
      await call("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        ...end,
        button: "left",
      });
      const { data } = await dragged;
      for (const type of ["dragEnter", "dragOver", "drop"])
        await call("Input.dispatchDragEvent", { type, ...end, data });
      await call("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        ...end,
        button: "left",
        clickCount: 1,
      });
    },
    /** Waits for `expression` to be true in the page, through reloads. */
    async until(what: string, expression: string, ms = 15_000) {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const yes = await evaluate<boolean>(`Boolean(${expression})`).catch(
          () => false,
        );
        if (yes) return;
        await sleep(50);
      }
      const shown = await evaluate<string>(
        "location.href + '\\n' + document.body.innerText",
      ).catch((error) => String(error));
      throw new Error(
        `timed out waiting for ${what}. The page showed:\n${shown}`,
      );
    },
    /** Types into the field with this label and presses Enter. */
    async type(label: string, text: string) {
      // The board shows once the tab has read its copy, a moment after the page loads
      const field = `document.querySelector('[aria-label="${label}"]')`;
      await this.until(`the field ${label}`, field);
      await evaluate(`${field}.focus()`);
      await call("Input.insertText", { text });
      await press("Enter");
    },
    cards: () =>
      evaluate<string[]>(
        "[...document.querySelectorAll('.card')].map((card) => card.textContent)",
      ),
    /** Empties the browser's HTTP cache, as it may do any time. The service worker's stays. */
    clearCache: () => call("Network.clearBrowserCache"),
    offline: (offline: boolean) =>
      call("Network.emulateNetworkConditions", {
        offline,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      }),
  };
}

const showsCard = (title: string) =>
  `[...document.querySelectorAll('.card')].some((card) => card.textContent === ${JSON.stringify(title)})`;

/** The app on a port that stays the same when it stops and starts again. */
async function serve() {
  const sql = new SQL(await database(admin, cleanup), { max: 10 });
  let app: Awaited<ReturnType<typeof start>> | undefined = await start({
    sql,
    port: 0,
  });
  const port = app.server.port!;
  cleanup.unshift(async () => {
    await app?.stop();
    await sql.close();
  });
  return {
    url: `http://127.0.0.1:${port}`,
    sql,
    /** No request reaches it: for the browser, there is no network. */
    async stop() {
      await app?.stop();
      app = undefined;
    },
    async start() {
      app = await start({ sql, port });
    },
    titles: async () =>
      (
        await sql`select data->>'title' as title from rows where data->>'kind' = 'card'`
      )
        .map((row: { title: string }) => row.title)
        .sort(),
  };
}

test("1 and 6: edits made offline outlive their tab, open with no network and reach the server", async () => {
  const server = await serve();
  const profile = await chrome.profile();
  const tab = await profile.tab(server.url);
  await tab.evaluate(
    "[...document.querySelectorAll('button')].find((b) => b.textContent === 'New board').click()",
  );
  await tab.until("a board", "location.pathname.startsWith('/b_')");
  const board = (await tab.evaluate<string>("location.pathname")).slice(1);
  await tab.until("the service worker", "navigator.serviceWorker.controller");

  await server.stop();
  await tab.type("New column", "To do");
  await tab.until(
    "the column",
    `document.querySelector('[aria-label="To do"]')`,
  );
  await tab.type("New card in To do", "Fix login");
  await tab.until("the card", showsCard("Fix login"));
  await tab.until(
    "the edits waiting",
    "document.querySelector('.status').textContent === 'Offline · 2 edits waiting'",
  );
  // The app must open from what the service worker keeps, not from the HTTP cache
  await tab.clearCache();
  await tab.close();

  const again = await profile.tab(`${server.url}/${board}`);
  await again.until("the edits, with no network", showsCard("Fix login"));
  // Until its first request fails, the tab cannot know there is no network
  await again.until(
    "the edits waiting",
    "document.querySelector('.status').textContent === 'Offline · 2 edits waiting'",
  );

  await server.start();
  await again.evaluate("dispatchEvent(new Event('online'))");
  await until("the edits at the server", async () =>
    (await server.titles()).includes("Fix login"),
  );
  await again.until(
    "the status",
    "document.querySelector('.status').textContent === 'Synced'",
  );
  const other = await (await chrome.profile()).tab(`${server.url}/${board}`);
  await other.until("the edits in another profile", showsCard("Fix login"));
});

test("8: two tabs with no network show each other's edits at once", async () => {
  const server = await serve();
  const profile = await chrome.profile();
  const url = `${server.url}/${newId("b_")}`;
  const one = await profile.tab(url);
  const two = await profile.tab(url);
  await one.until("the board", "document.querySelector('.board')");
  await two.until("the board", "document.querySelector('.board')");

  await server.stop();
  await one.type("New column", "To do");
  await two.until(
    "the column in the other tab",
    `document.querySelector('[aria-label="To do"]')`,
  );
  await two.type("New card in To do", "Fix login");
  await one.until("the card in the first tab", showsCard("Fix login"));
});

test("5: two profiles on one board, one of them offline a while, end showing the table", async () => {
  const server = await serve();
  const url = `${server.url}/${newId("b_")}`;
  const a = await (await chrome.profile()).tab(url);
  const b = await (await chrome.profile()).tab(url);
  await a.until("the board", "document.querySelector('.board')");
  await a.type("New column", "To do");
  await b.until("the column", `document.querySelector('[aria-label="To do"]')`);

  await b.offline(true);
  await a.type("New card in To do", "From A");
  await b.type("New card in To do", "From B");
  await b.until(
    "the edit waiting",
    "document.querySelector('.status').textContent === 'Offline · 1 edit waiting'",
  );
  expect(await b.cards()).toEqual(["From B"]);

  await b.offline(false);
  const both = ["From A", "From B"];
  await a.until(
    "both cards in A",
    `${showsCard("From A")} && ${showsCard("From B")}`,
  );
  await b.until(
    "both cards in B",
    `${showsCard("From A")} && ${showsCard("From B")}`,
  );
  expect(await server.titles()).toEqual(both);
  expect((await a.cards()).sort()).toEqual(both);
  expect((await b.cards()).sort()).toEqual(both);
  expect(await a.cards()).toEqual(await b.cards());
});

const card = (title: string) =>
  `[...document.querySelectorAll('.card')].find((card) => card.textContent === ${JSON.stringify(title)})`;
const column = (title: string) =>
  `document.querySelector(${JSON.stringify(`[aria-label="${title}"]`)})`;
const order = (selector: string) =>
  `[...document.querySelectorAll(${JSON.stringify(selector)})].map((one) => one.textContent).join(", ")`;

/** A board with columns and cards, each added once the last one shows. */
async function board(url: string, columns: Record<string, string[]>) {
  const tab = await (await chrome.profile()).tab(url);
  await tab.until("the board", "document.querySelector('.board')");
  for (const [title, cards] of Object.entries(columns)) {
    await tab.type("New column", title);
    await tab.until(`the column ${title}`, column(title));
    for (const one of cards) {
      await tab.type(`New card in ${title}`, one);
      await tab.until(`the card ${one}`, card(one));
    }
  }
  return tab;
}

test("the board: every action works from a keyboard, and every control has a name", async () => {
  const server = await serve();
  const tab = await board(`${server.url}/${newId("b_")}`, {
    "To do": ["Fix login", "Write docs"],
    Done: [],
  });
  expect(await tab.unlabeled()).toEqual([]);

  await tab.open("Untitled board");
  expect(await tab.unlabeled()).toEqual([]);
  await tab.fill("Title", "Launch");
  await tab.press("Enter");
  await tab.until(
    "the title",
    "document.querySelector('h1').textContent === 'Launch'",
  );

  await tab.open("Fix login");
  expect(await tab.unlabeled()).toEqual([]);
  await tab.fill("Title", "Fix sign-in");
  await tab.fill("Description", "It fails on Safari.");
  await tab.choose("Place", "First in 'Done'");
  await tab.focus("button", "Save");
  await tab.press("Enter");
  await tab.until(
    "the card in Done",
    `${column("Done")}.textContent.includes('Fix sign-in')`,
  );
  await tab.until(
    "focus on the moved card",
    "document.activeElement.textContent === 'Fix sign-in'",
  );

  await tab.open("Done");
  expect(await tab.unlabeled()).toEqual([]);
  await tab.fill("Title", "Shipped");
  await tab.choose("Place", "First");
  // Enter on a menu does not send its form on Linux, as HTML says
  await tab.focus("button", "Save");
  await tab.press("Enter");
  await tab.until(
    "the column first",
    `${order(".column h2")} === 'Shipped, To do'`,
  );
  await tab.until(
    "focus on the moved column",
    "document.activeElement.textContent === 'Shipped'",
  );

  await tab.open("Write docs");
  await tab.fill("Title", "Not saved");
  await tab.press("Escape");
  await tab.until("the dialog closed", "!document.querySelector('dialog')");
  await tab.open("Write docs");
  await tab.focus("button", "Delete card");
  await tab.press("Enter");
  await tab.until("the card gone", `!${card("Write docs")}`);

  await tab.open("To do");
  await tab.focus("button", "Delete column");
  await tab.press("Enter");
  await tab.until("the column gone", `!${column("To do")}`);

  await until("the server's table", async () => {
    const rows =
      await server.sql`select data from rows where data is not null order by data->>'kind'`;
    return Bun.deepEquals(
      rows.map(({ data }: any) => [data.kind, data.title, data.description]),
      [
        ["board", "Launch", undefined],
        ["card", "Fix sign-in", "It fails on Safari."],
        ["column", "Shipped", undefined],
      ],
    );
  });
});

test("cards and columns move by dragging", async () => {
  const server = await serve();
  const tab = await board(`${server.url}/${newId("b_")}`, {
    "To do": ["A", "B", "C"],
    Done: [],
  });

  await tab.drag(card("C"), card("A"), 0.5, 0.1);
  await tab.until(
    "C first",
    `${order("[aria-label='To do'] .card")} === 'C, A, B'`,
  );
  await tab.drag(card("C"), card("B"), 0.5, 0.9);
  await tab.until(
    "C last again",
    `${order("[aria-label='To do'] .card")} === 'A, B, C'`,
  );
  await tab.drag(card("A"), column("Done"), 0.5, 0.9);
  await tab.until("A in Done", `${order("[aria-label='Done'] .card")} === 'A'`);
  await tab.drag(
    `${column("Done")}.querySelector('h2')`,
    column("To do"),
    0.1,
    0.5,
  );
  await tab.until("Done first", `${order(".column h2")} === 'Done, To do'`);

  const other = await (
    await chrome.profile()
  ).tab(await tab.evaluate("location.href"));
  await other.until(
    "the same board elsewhere",
    `${order(".column h2")} === 'Done, To do' && ${order(".card")} === 'A, B, C'`,
  );
});

test("one person changes a card's title and another its description, and both changes stay", async () => {
  const server = await serve();
  const url = `${server.url}/${newId("b_")}`;
  const a = await board(url, { "To do": ["Fix login"] });
  const b = await (await chrome.profile()).tab(url);
  await b.until("the card", card("Fix login"));

  await a.open("Fix login");
  await b.open("Fix login");
  await b.fill("Description", "It fails on Safari.");
  await b.focus("button", "Save");
  await b.press("Enter");
  await until(
    "the description at the server",
    async () =>
      (
        await server.sql`select 1 from rows where data->>'description' = 'It fails on Safari.'`
      ).length,
  );
  await a.fill("Title", "Fix sign-in");
  await a.press("Enter");

  await b.until("the new title", card("Fix sign-in"));
  await until(
    "both changes at the server",
    async () =>
      (
        await server.sql`select 1 from rows where data->>'title' = 'Fix sign-in' and data->>'description' = 'It fails on Safari.'`
      ).length,
  );
});
