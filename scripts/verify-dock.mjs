// The specialist dock, driven in real Chromium against a fake agent layer.
//
// jsdom proves the reducer and the reconnect contract (tests/ui/
// specialist-dock.test.tsx); it cannot say whether the dock fits a 256px rail,
// reads in both themes, or survives a real `fetch` + `ReadableStream` reading
// real Server-Sent Events across a real CORS boundary. This does.
//
// Two local servers:
//   - the gallery (/tmp/design-gallery, `npm run gallery` builds it) plus
//     Operate's token route, answering with a person token for
//   - a fake agent layer on another origin: /v1/dock/agents, /items, /stream
//     (a state, live changes, then `end` so the dock must reconnect),
//     /summon and /suggestions, with the CORS the real one sends.
//
// Shots at 390 and 1440, light and dark, go to $DOCK_SHOTS (default
// /tmp/dock-shots). It fails on a page error, a missed live update, a
// reconnect that did not happen, or a rail that overflows sideways.

import { chromium } from "playwright-core";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { CHROME } from "./lib/browser.mjs";

const GALLERY = "/tmp/design-gallery";
const SHOTS = process.env.DOCK_SHOTS ?? "/tmp/dock-shots";
const APP_PORT = 4610;
const DOCK_PORT = 4611;
const APP = `http://127.0.0.1:${APP_PORT}`;
const DOCK = `http://127.0.0.1:${DOCK_PORT}`;
mkdirSync(SHOTS, { recursive: true });

if (!existsSync(join(GALLERY, "dock.html"))) {
  console.error("No dock page in the gallery. Run `node scripts/build-gallery.mjs`.");
  process.exit(1);
}

// ── The fake agent layer ──

const urn = (id) => `urn:admetos:agents:agent:${id}`;
const agent = (id, name, over = {}) => ({
  urn: urn(id),
  agentId: `agt_${id}`,
  name,
  home: { app: id },
  kind: "specialist",
  avatarSeed: id,
  presence: "idle",
  needsYou: 0,
  pinned: false,
  ...over,
});
const AGENTS = [
  agent("operate", "Operate", {
    presence: "working",
    needsYou: 2,
    workingOn: { urn: "urn:admetos:operate:task:t1", title: "Billing migration", openUrl: `${APP}/dock.html#t1` },
  }),
  agent("podium", "Podium", { pinned: true }),
  agent("scalar", "Scalar", { presence: "offline" }),
  agent("govern", "Govern", { presence: "paused" }),
];
const now = () => new Date().toISOString();
const CARD = {
  id: "cd_1",
  agentUrn: urn("operate"),
  kind: "brief",
  title: "Three tasks slipped this week",
  body: "All three wait on the same review. Moving it up would unblock them.",
  createdAt: now(),
};
const SUGGESTION = {
  id: "sg_1",
  agentUrn: urn("operate"),
  title: "Create follow-up tasks from Tuesday's call",
  reason: "Four action items were agreed and none is tracked yet.",
  tool: "create_task",
  argumentHash: "h1",
  entity: "urn:admetos:podium:call:c7",
  status: "pending",
  createdAt: now(),
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
};
const MESSAGE = { id: "m0", author: "agent", text: "I moved the review to Thursday.", at: now() };

const seen = { tokens: [], streams: [], summons: 0, decisions: 0 };
let endFirst = null;
const cors = {
  "access-control-allow-origin": APP,
  "access-control-allow-headers": "authorization, content-type, accept",
  "access-control-allow-methods": "GET, POST, PUT, OPTIONS",
};

const dock = createServer(async (req, res) => {
  const url = new URL(req.url, DOCK);
  if (req.method === "OPTIONS") return res.writeHead(204, cors).end();
  const auth = req.headers.authorization ?? "";
  if (!auth.startsWith("Bearer at_")) return res.writeHead(401, cors).end();
  const json = (body, status = 200) =>
    res.writeHead(status, { ...cors, "content-type": "application/json" }).end(JSON.stringify(body));
  const body = await new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => resolve(raw ? JSON.parse(raw) : null));
  });

  if (url.pathname === "/v1/dock/agents") return json({ org: "org_acme", agents: AGENTS });
  if (url.pathname === "/v1/dock/items") {
    return json({
      org: "org_acme",
      person: "usr_ada",
      items: [
        { kind: "message", at: now(), agentUrn: urn("operate"), threadId: "th_1", message: MESSAGE },
        { kind: "card", at: now(), card: CARD },
        { kind: "suggestion", at: now(), suggestion: SUGGESTION },
      ],
    });
  }
  if (url.pathname === "/v1/dock/stream") {
    const n = seen.streams.push(auth);
    res.writeHead(200, { ...cors, "content-type": "text/event-stream", "cache-control": "no-store" });
    const send = (e) => res.write(`event: dock\ndata: ${JSON.stringify(e)}\n\n`);
    // The dock's own rows: Operate's specialist first, then the pin.
    send({
      t: "state",
      state: {
        org: "org_acme",
        person: "usr_ada",
        app: "operate",
        agents: [AGENTS[0], AGENTS[1]],
        cards: [CARD],
        suggestions: n === 1 ? [SUGGESTION] : [],
      },
    });
    res.write(": keepalive\n\n");
    const timers = [
      setTimeout(
        () =>
          send({
            t: "agent.updated",
            agent: {
              ...AGENTS[1],
              presence: "working",
              workingOn: { urn: "urn:admetos:podium:call:c1", title: "Weekly sync notes", openUrl: `${APP}/dock.html#c1` },
            },
          }),
        800,
      ),
    ];
    // The first stream ends as a five-minute token would (shortly after the
    // suggestion is decided, so every width gets to decide it): the dock must
    // get a fresh token and reconnect, and the new state must replace the old.
    if (n === 1) endFirst = () => (send({ t: "end", reason: "expired" }), res.end());
    // The accepted suggestion waited on an approval in Admetos; the outcome
    // arrives as Operate's card for the same record and replaces it.
    if (n === 2 && seen.decisions > 0) {
      timers.push(
        setTimeout(
          () =>
            send({
              t: "card.created",
              card: { ...CARD, id: "cd_2", kind: "handoff", title: "Created four follow-up tasks", body: "Approved in Admetos.", focus: SUGGESTION.entity, createdAt: now() },
            }),
          600,
        ),
      );
    }
    req.on("close", () => timers.forEach(clearTimeout));
    return;
  }
  if (url.pathname === "/v1/dock/summon" && req.method === "POST") {
    seen.summons += 1;
    return json({
      threadId: "th_1",
      messages: [
        { id: `p${seen.summons}`, author: "person", text: body.text, at: now() },
        { id: `a${seen.summons}`, author: "agent", text: "Two tasks wait on the API review. I can ping the reviewer.", at: now() },
      ],
      delegations: [],
    });
  }
  if (url.pathname.startsWith("/v1/dock/suggestions/") && req.method === "POST") {
    seen.decisions += 1;
    setTimeout(() => endFirst?.(), 1500);
    // Accepting starts a write Govern holds for an approval.
    return json(
      body.outcome === "accept"
        ? { id: "sg_1", status: "pending", waiting: { on: "admetos" } }
        : { id: "sg_1", status: "rejected" },
    );
  }
  if (url.pathname.startsWith("/v1/dock/cards/")) return json({ ok: true });
  return json({ error: "not_found" }, 404);
});

// ── The gallery, plus Operate's token route ──

const TYPES = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".woff2": "font/woff2",
  ".map": "application/json",
};
const app = createServer((req, res) => {
  const path = normalize(decodeURIComponent((req.url ?? "/").split("?")[0]));
  if (path === "/api/auth/admetos/dock/token" && req.method === "POST") {
    const n = seen.tokens.push(Date.now());
    return res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(
      JSON.stringify({
        signedIn: true,
        org: "org_acme",
        url: DOCK,
        accessToken: `at_${n}`,
        expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
      }),
    );
  }
  const file = join(GALLERY, path === "/" ? "dock.html" : path);
  if (!file.startsWith(GALLERY) || !existsSync(file)) return res.writeHead(404).end();
  res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "text/plain" });
  res.end(readFileSync(file));
});

await new Promise((r) => dock.listen(DOCK_PORT, "127.0.0.1", r));
await new Promise((r) => app.listen(APP_PORT, "127.0.0.1", r));

// ── Drive it ──

const browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
const failures = [];
const fail = (msg) => {
  failures.push(msg);
  console.error(`FAIL ${msg}`);
};

for (const width of [1440, 390]) {
  for (const theme of ["dark", "light"]) {
    const tag = `${width}-${theme}`;
    for (const k of Object.keys(seen)) seen[k] = Array.isArray(seen[k]) ? [] : 0;
    const page = await browser.newPage({
      viewport: { width, height: width > 500 ? 900 : 844 },
      deviceScaleFactor: 2,
    });
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.addInitScript((t) => localStorage.setItem("theme", t), theme);
    await page.goto(`${APP}/dock.html`);
    await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);

    if (width < 768) {
      await page.getByRole("button", { name: /toggle sidebar/i }).first().click();
    }
    const rail = page.locator('[data-sidebar="sidebar"]').first();
    await page.getByText("Specialists", { exact: true }).waitFor({ timeout: 10_000 });

    // The live change arrives over the stream.
    await page.getByText("Weekly sync notes").waitFor({ timeout: 5_000 }).catch(() => fail(`${tag}: live update never drawn`));
    await page.waitForTimeout(300);
    await rail.screenshot({ path: join(SHOTS, `${tag}-rail.png`) });

    // Expanded: card, suggestion, thread and composer, inside the rail.
    await page.getByRole("button", { name: /^Operate/ }).first().click();
    await page.getByRole("textbox", { name: "Ask Operate" }).waitFor();
    await page.getByText(CARD.title).scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    await rail.screenshot({ path: join(SHOTS, `${tag}-operate.png`) });
    // Opening a specialist never moves focus into the composer: its ring is
    // the app's own field focus (.soft-field), shown only once a person types.
    if (await page.evaluate(() => document.activeElement?.tagName === "TEXTAREA")) {
      fail(`${tag}: opening a specialist focused the composer`);
    }
    // The presence line starts under the agent's name, as part of its row.
    const indent = await page.evaluate(() => {
      const row = [...document.querySelectorAll('[data-slot="sidebar-menu-button"]')].find((x) =>
        x.textContent.includes("Operate"),
      );
      const name = row.querySelectorAll(":scope > span")[1].getBoundingClientRect().left;
      const line = document.querySelector('[id^="dock-"] > p');
      return line.getBoundingClientRect().left + parseFloat(getComputedStyle(line).paddingLeft) - name;
    });
    if (Math.abs(indent) > 1) fail(`${tag}: the presence line sits ${indent}px off the agent's name`);
    await page.screenshot({ path: join(SHOTS, `${tag}-page.png`) });

    // Accepting a suggestion Admetos holds: it stays, waiting, with nothing left to press.
    await page.getByRole("button", { name: "Accept" }).click();
    const waitingLine = page.getByText("Waiting for approval in Admetos");
    await waitingLine.waitFor({ timeout: 5_000 }).catch(() => fail(`${tag}: waiting line never drawn`));
    if (await page.getByRole("button", { name: "Accept" }).count()) fail(`${tag}: a waiting suggestion still offers Accept`);
    await waitingLine.scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    await rail.screenshot({ path: join(SHOTS, `${tag}-waiting.png`) });

    // Summon, and the answer lands in the thread.
    await page.getByRole("textbox", { name: "Ask Operate" }).fill("What's blocked?");
    await page.keyboard.press("Enter");
    const answer = page.getByText("Two tasks wait on the API review", { exact: false });
    await answer.waitFor({ timeout: 5_000 }).catch(() => fail(`${tag}: summon answer never drawn`));
    await page.getByRole("textbox", { name: "Ask Operate" }).scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    await rail.screenshot({ path: join(SHOTS, `${tag}-thread.png`) });

    // The first stream ended: a fresh token, a second connection, and the
    // new state (no suggestion) replaced the old one.
    await page.waitForTimeout(3200);
    if (seen.streams.length < 2) fail(`${tag}: no reconnect after end (${seen.streams.length} streams)`);
    else if (seen.streams[0] === seen.streams[1]) fail(`${tag}: reconnected with the same token`);
    if (seen.tokens.length < 2) fail(`${tag}: no fresh token after end`);
    if (await page.getByText(SUGGESTION.title).count()) fail(`${tag}: old state survived the reconnect`);
    if (!(await answer.count())) fail(`${tag}: the thread was lost on reconnect`);
    if (await waitingLine.count()) fail(`${tag}: the waiting suggestion outlived its card`);
    if (!(await page.getByText("Created four follow-up tasks").count())) fail(`${tag}: the outcome card never drawn`);
    await rail.screenshot({ path: join(SHOTS, `${tag}-after-reconnect.png`) });

    const overflow = await rail.evaluate((el) => {
      const content = el.querySelector('[data-sidebar="content"]') ?? el;
      return content.scrollWidth - content.clientWidth;
    });
    if (overflow > 1) fail(`${tag}: the rail overflows sideways by ${overflow}px`);
    // A specialist's name starts where a nav label does, and on the icon rail
    // its glyph sits on the nav glyphs' axis.
    const geometry = () =>
      page.evaluate(() => {
        const rows = [...document.querySelectorAll('[data-slot="sidebar-menu-button"]')];
        const home = rows.find((x) => x.textContent.trim() === "Home");
        const spec = rows.find((x) => x.textContent.includes("Scalar"));
        const box = (el) => el.getBoundingClientRect();
        const center = (el) => box(el).left + box(el).width / 2;
        return {
          label: box(spec.querySelectorAll(":scope > span")[1]).left - box(home.querySelector("span")).left,
          axis: center(spec.querySelector(":scope > span")) - center(home.querySelector("svg")),
        };
      });
    const open = await geometry();
    if (Math.abs(open.label) > 1) fail(`${tag}: specialist names sit ${open.label}px off the nav labels`);
    if (width > 768) {
      await page.getByRole("button", { name: /toggle sidebar/i }).first().click();
      await page.waitForTimeout(500);
      const shut = await geometry();
      if (Math.abs(shut.axis) > 1) fail(`${tag}: on the icon rail the glyphs sit ${shut.axis}px off the nav glyphs`);
      // The rail shows the mode switch as one glyph, never the segmented control.
      const segmented = await page.evaluate(() => {
        const g = document.querySelector('[aria-label="Switch dashboard"]');
        return g ? g.getBoundingClientRect().width : 0;
      });
      if (segmented > 0) fail(`${tag}: the Work/Chat segmented control shows on the icon rail`);
      await rail.screenshot({ path: join(SHOTS, `${tag}-icon-rail.png`) });
    }
    for (const e of errors) fail(`${tag}: page error ${e}`);
    console.log(
      `${tag}: streams=${seen.streams.length} tokens=${seen.tokens.length} summons=${seen.summons} errors=${errors.length}`,
    );
    await page.close();
  }
}

await browser.close();
dock.close();
app.close();
console.log(`shots → ${SHOTS}`);
if (failures.length) process.exit(1);
