import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { seedDefaultStatuses } from "../convex/listStatuses";
import {
  LINK_RELATIONS,
  OBJECT_URN_PATTERN,
  UNIVERSAL_KINDS,
  operateUrn,
  parseUrn,
  readLinks,
  workState,
} from "../convex/_admetosObjects";
import manifest from "../public/.well-known/admetos-app.json";

// Operate's records in the Admetos shared model: their names, and the
// one-id URLs other apps open them by. The envelope shapes are pinned in
// admetos-bus.test.ts; this file covers the names and the redirect.

const modules = import.meta.glob("../convex/**/*.*s");

// The contract source, when the platform is checked out beside this repo.
const CONTRACT = path.resolve(__dirname, "../../Admetos/platform/packages/contracts/src/objects.ts");

describe("the copied vocabulary", () => {
  it("is the contract's", () => {
    expect([...UNIVERSAL_KINDS]).toEqual([
      "person",
      "organization",
      "agent",
      "work",
      "document",
      "thread",
      "message",
      "meeting",
      "run",
      "file",
      "claim",
    ]);
    expect([...LINK_RELATIONS]).toEqual(["from", "about", "part_of", "blocks", "mentions", "result_of", "same_as"]);
  });

  it.skipIf(!fs.existsSync(CONTRACT))("matches the contract source beside this repo", () => {
    const src = fs.readFileSync(CONTRACT, "utf8");
    const list = (name: string) =>
      [...(new RegExp(`export const ${name} = \\[([\\s\\S]*?)\\] as const`).exec(src)?.[1] ?? "").matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
    expect(list("UNIVERSAL_KINDS")).toEqual([...UNIVERSAL_KINDS]);
    expect(list("LINK_RELATIONS")).toEqual([...LINK_RELATIONS]);
    expect(src).toContain(`export const OBJECT_URN_PATTERN = /${OBJECT_URN_PATTERN.source}/;`);
  });

  it("keeps a link's kind when it is one of the contract's, the newest included", () => {
    expect(readLinks([{ rel: "about", urn: "urn:admetos:symbolic:claim:c1", is: "claim" }])).toEqual([
      { rel: "about", urn: "urn:admetos:symbolic:claim:c1", is: "claim" },
    ]);
  });
});

describe("names", () => {
  it("forms and parses urns the contract accepts", () => {
    const urn = operateUrn("task", "k17abc");
    expect(urn).toBe("urn:admetos:operate:task:k17abc");
    expect(OBJECT_URN_PATTERN.test(urn)).toBe(true);
    expect(parseUrn(urn)).toEqual({ app: "operate", kind: "task", id: "k17abc" });
    // Four segments is an audience, not a record.
    expect(parseUrn("urn:admetos:app:operate")).toBeNull();
    expect(() => operateUrn("task", "has space")).toThrow();
  });

  it("maps status categories to work states", () => {
    expect(workState("open")).toBe("open");
    expect(workState("in_progress")).toBe("active");
    expect(workState("complete")).toBe("done");
    expect(workState("closed")).toBe("canceled");
    expect(workState(undefined)).toBe("open");
  });

  it("reads links from untrusted input and keeps at most twenty", () => {
    const many = Array.from({ length: 30 }, (_, i) => ({
      rel: "mentions",
      urn: `urn:admetos:podium:call:c${i}`,
    }));
    expect(readLinks(many)).toHaveLength(20);
    expect(readLinks([{ rel: "likes", urn: "urn:admetos:podium:call:c1" }])).toEqual([]);
    expect(readLinks("nope")).toEqual([]);
  });
});

describe("opening a record by id", () => {
  const OWNER = "usr_owner001";
  const STRANGER = "usr_strangr1";

  async function seed() {
    const t = convexTest(schema, modules);
    const ids = await t.run(async (ctx) => {
      const ws = await ctx.db.insert("workspaces", {
        name: "Acme",
        slug: "acme",
        ownerClerkId: OWNER,
        createdAt: 0,
      });
      await ctx.db.insert("memberships", {
        workspaceId: ws,
        userClerkId: OWNER,
        role: "owner",
        joinedAt: 0,
      });
      const space = await ctx.db.insert("spaces", {
        name: "HQ",
        parentType: "workspace",
        parentId: ws,
        position: 0,
        createdAt: 0,
      });
      const project = await ctx.db.insert("projects", {
        name: "Launch",
        spaceId: space,
        position: 0,
        createdAt: 0,
      });
      const list = await ctx.db.insert("lists", {
        name: "Board",
        parentType: "project",
        parentId: project,
        position: 0,
        createdAt: 0,
      });
      const [open] = await seedDefaultStatuses(ctx, list);
      const task = await ctx.db.insert("tasks", {
        listId: list,
        title: "Write the post",
        statusId: open,
        assigneeClerkIds: [],
        createdByClerkId: OWNER,
        position: 0,
        createdAt: 0,
      });
      const comment = await ctx.db.insert("messages", {
        parentType: "task",
        parentId: task,
        authorClerkId: OWNER,
        body: "Looks good",
        createdAt: 0,
      });
      const question = await ctx.db.insert("planNodes", {
        projectId: project,
        scopeType: "workspace",
        scopeId: ws,
        kind: "question",
        body: "Which day?",
        authorType: "user",
        authorId: OWNER,
        authorName: "Owner",
        createdAt: 0,
      });
      const decision = await ctx.db.insert("planNodes", {
        projectId: project,
        scopeType: "workspace",
        scopeId: ws,
        kind: "decision",
        parentId: question,
        body: "Tuesday",
        authorType: "user",
        authorId: OWNER,
        authorName: "Owner",
        createdAt: 0,
      });
      const channel = await ctx.db.insert("channels", {
        scopeType: "workspace",
        scopeId: ws,
        name: "launch",
        createdByActorId: OWNER,
        createdAt: 0,
      });
      const agent = await ctx.db.insert("agents", {
        name: "bot",
        parentType: "workspace",
        parentId: ws,
        status: "active",
        createdByClerkId: OWNER,
        createdAt: 0,
      });
      const run = await ctx.db.insert("agentRuns", {
        agentId: agent,
        taskId: task,
        title: "Draft",
        status: "running",
        startedAt: 0,
      });
      const loneRun = await ctx.db.insert("agentRuns", {
        agentId: agent,
        title: "Sweep",
        status: "succeeded",
        startedAt: 0,
      });
      return { ws, list, task, comment, project, question, decision, channel, agent, run, loneRun };
    });
    return { t, ...ids };
  }

  it("sends a member to the record's real page", async () => {
    const s = await seed();
    const as = s.t.withIdentity({ subject: OWNER });
    const at = (kind: string, id: string) => as.query(api.objects.locate, { kind, id });
    const taskHref = `/dashboard/l/${s.list}/t/${s.task}`;
    expect(await at("task", s.task)).toBe(taskHref);
    expect(await at("comment", s.comment)).toBe(taskHref);
    expect(await at("run", s.run)).toBe(taskHref);
    expect(await at("run", s.loneRun)).toBe(`/dashboard/agents/${s.agent}`);
    expect(await at("question", s.question)).toBe(`/dashboard/p/${s.project}/plan`);
    expect(await at("decision", s.decision)).toBe(`/dashboard/p/${s.project}/plan`);
    // A claim is `<decisionId>.<madeAt>`, read on its decision's plan.
    expect(await at("claim", `${s.decision}.1765000000000`)).toBe(`/dashboard/p/${s.project}/plan`);
    expect(await at("claim", `${s.question}.1765000000000`)).toBeNull();
    expect(await at("channel", s.channel)).toBe(
      `/dashboard/w/${s.ws}?tab=chat&channel=${s.channel}`,
    );
    // A question is not a decision, and nonsense is nothing.
    expect(await at("decision", s.question)).toBeNull();
    expect(await at("task", "not-an-id")).toBeNull();
    expect(await at("spaceship", s.task)).toBeNull();
  });

  it("answers null to anyone outside the workspace, the same as missing", async () => {
    const s = await seed();
    const as = s.t.withIdentity({ subject: STRANGER });
    for (const [kind, id] of [
      ["task", s.task],
      ["comment", s.comment],
      ["run", s.run],
      ["run", s.loneRun],
      ["question", s.question],
      ["decision", s.decision],
      ["claim", `${s.decision}.1765000000000`],
      ["channel", s.channel],
    ] as const) {
      expect(await as.query(api.objects.locate, { kind, id: id as Id<never> })).toBeNull();
    }
    expect(await s.t.query(api.objects.locate, { kind: "task", id: s.task })).toBeNull();
  });

  it("every redirect url in the manifest names a kind the redirect answers", () => {
    const redirected = manifest.objects
      .filter((o) => o.url.includes("/dashboard/o/"))
      .map((o) => o.kind)
      .sort();
    expect(redirected).toEqual(["channel", "claim", "comment", "decision", "process", "process_instance", "question", "run", "sprint", "task"]);
    for (const o of manifest.objects) {
      if (o.url.includes("/dashboard/o/")) {
        expect(o.url).toBe(`https://operate.to/dashboard/o/${o.kind}/{id}`);
      }
    }
  });
});
