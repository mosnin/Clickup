import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api, internal } from "../convex/_generated/api";
import { HUMAN_AI_BURST_RULE } from "../convex/_rateLimit";

// Every public action that spends the deployment's model key is a signed-in
// person's request and counts against one assistant budget. Without that,
// `panelIntent.draftPanel` was an open relay to the model for anyone holding
// the deployment URL, and the writer, Brain and task drafts had no ceiling.

const modules = import.meta.glob("../convex/**/*.*s");

const ALICE = { subject: "user_alice", email: "alice@acme.test" };

function completion(content: string) {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-test",
      object: "chat.completion",
      created: 0,
      model: "gpt-4o-mini",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content },
          finish_reason: "stop",
        },
      ],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

async function setup() {
  const t = convexTest(schema, modules);
  const userId = await t.run((ctx) =>
    ctx.db.insert("users", { clerkId: ALICE.subject, email: ALICE.email }),
  );
  return { t, userId };
}

const savedKey = process.env.OPENAI_API_KEY;
beforeEach(() => {
  delete process.env.OPENAI_API_KEY;
});
afterEach(() => {
  vi.unstubAllGlobals();
  if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = savedKey;
});

describe("the assistant budget", () => {
  it("refuses draftPanel without a signed-in person", async () => {
    const { t } = await setup();
    await expect(
      t.action(api.panelIntent.draftPanel, {
        sentence: "make it a donut",
        vocabulary: {},
      }),
    ).rejects.toThrow(/Not authenticated/);
  });

  it("refuses a draftPanel request carrying an oversized prompt", async () => {
    const { t } = await setup();
    process.env.OPENAI_API_KEY = "sk-test";
    const fetchMock = vi.fn(async () => completion("{}"));
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      t.withIdentity(ALICE).action(api.panelIntent.draftPanel, {
        sentence: "make it a donut",
        vocabulary: { padding: "x".repeat(100_000) },
      }),
    ).rejects.toThrow(/too large/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("counts every model call and stops at the ceiling", async () => {
    const { t } = await setup();
    process.env.OPENAI_API_KEY = "sk-test";
    const fetchMock = vi.fn(async () =>
      completion(JSON.stringify({ shape: "donut", said: "A donut." })),
    );
    vi.stubGlobal("fetch", fetchMock);
    const alice = t.withIdentity(ALICE);

    for (let i = 0; i < HUMAN_AI_BURST_RULE.limit - 1; i++) {
      await alice.action(api.ai.writerContinue, { prompt: "Go on" });
    }
    await expect(
      alice.action(api.panelIntent.draftPanel, {
        sentence: "make it a donut",
        vocabulary: {},
      }),
    ).resolves.toMatchObject({ ok: true });
    const callsAtCeiling = fetchMock.mock.calls.length;

    await expect(
      alice.action(api.ai.writerContinue, { prompt: "Go on" }),
    ).rejects.toThrow(/Too many assistant requests/);
    await expect(
      alice.action(api.ai.taskAutofill, { title: "Ship it" }),
    ).rejects.toThrow(/Too many assistant requests/);
    await expect(
      alice.action(api.panelIntent.draftPanel, {
        sentence: "make it a donut",
        vocabulary: {},
      }),
    ).resolves.toMatchObject({
      ok: false,
      message: expect.stringMatching(/Too many assistant requests/),
    });
    expect(fetchMock.mock.calls.length).toBe(callsAtCeiling);
  });

  it("refuses a suspended account", async () => {
    const { t, userId } = await setup();
    await t.run((ctx) =>
      ctx.db.patch(userId, { suspendedAt: Date.now(), suspendedReason: "test" }),
    );
    await expect(
      t.withIdentity(ALICE).mutation(internal.aiDb._takeHumanAiCall, {}),
    ).rejects.toThrow(/suspended/i);
  });
});
