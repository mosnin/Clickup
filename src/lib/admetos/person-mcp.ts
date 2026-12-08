import { createMcpHandler, withMcpAuth } from "mcp-handler";
import { continueTrace } from "@convex/_admetosBus";
import { withTrace } from "@convex/_admetosTrace";
import { z } from "zod";
import { ConvexHttpClient } from "convex/browser";
import { ConvexError } from "convex/values";
import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import {
  ADMETOS_AGENT_READ_SCOPE,
  ADMETOS_AGENT_WRITE_SCOPE,
} from "@convex/_admetos";

// The MCP tools a PERSON's AI client gets through the Admetos MCP gateway.
//
// The agent catalog in app/api/[transport]/route.ts is written for agents:
// claims, runs, budgets, heartbeats. A person asking their assistant "what is
// on my plate" is not an agent and should not be handed that vocabulary, or
// an agent row to act through. These tools call convex/admetosPeople.ts, which
// signs the call in as the person and runs the app's own authorization, so a
// person's assistant can do exactly what that person can do in the workspace
// the token names, and no more.
//
// `_meta["com.admetos/scopes"]` is the gateway's contract: it lists a tool
// only when the exchanged token carries every scope named there.

const META_SCOPES = "com.admetos/scopes";

let client: ConvexHttpClient | null = null;
function convex(): ConvexHttpClient {
  if (!client) {
    const url = process.env.NEXT_PUBLIC_CONVEX_URL;
    if (!url) throw new Error("NEXT_PUBLIC_CONVEX_URL is not configured");
    client = new ConvexHttpClient(url);
  }
  return client;
}

function epochMs(value: string | number | null | undefined) {
  if (value === undefined || value === null) return value;
  if (typeof value === "number") return value;
  const t = new Date(value).getTime();
  if (Number.isNaN(t)) throw new Error(`Invalid date: ${value}`);
  return t;
}

const priority = z.enum(["urgent", "high", "normal", "low"]);
const date = z
  .union([z.string(), z.number()])
  .describe("ISO 8601 date/time or epoch milliseconds");

type PersonTool = {
  name: string;
  description: string;
  write: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- zod raw shapes are heterogeneous by design
  shape: Record<string, any>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- validated by zod before reaching run()
  run: (token: string, args: any) => Promise<unknown>;
};

export const PERSON_TOOLS: PersonTool[] = [
  {
    name: "whoami",
    description:
      "Who this connection acts as in Operate: you, the workspace, your role, and whether it can make changes.",
    write: false,
    shape: {},
    run: (token) => convex().query(api.admetosPeople.whoami, { token }),
  },
  {
    name: "get_tree",
    description:
      "The spaces, projects and lists you can open in this workspace, with their ids.",
    write: false,
    shape: {},
    run: (token) => convex().query(api.admetosPeople.tree, { token }),
  },
  {
    name: "list_tasks",
    description: "The tasks in one list, with status, priority, due date and assignees.",
    write: false,
    shape: { listId: z.string() },
    run: (token, a) =>
      convex().query(api.admetosPeople.listTasks, {
        token,
        listId: a.listId as Id<"lists">,
      }),
  },
  {
    name: "get_task",
    description: "One task in full, with the statuses its list allows.",
    write: false,
    shape: { taskId: z.string() },
    run: (token, a) =>
      convex().query(api.admetosPeople.getTask, {
        token,
        taskId: a.taskId as Id<"tasks">,
      }),
  },
  {
    name: "create_task",
    description: "Add a task to a list, as you.",
    write: true,
    shape: {
      listId: z.string(),
      title: z.string(),
      description: z.string().optional(),
      priority: priority.optional(),
      dueDate: date.optional(),
    },
    run: (token, a) =>
      convex().mutation(api.admetosPeople.createTask, {
        token,
        listId: a.listId as Id<"lists">,
        title: a.title,
        description: a.description,
        priority: a.priority,
        dueDate: epochMs(a.dueDate) ?? undefined,
      }),
  },
  {
    name: "update_task",
    description:
      "Change a task's title, description, status, priority or due date, as you. Pass null to clear priority or due date.",
    write: true,
    shape: {
      taskId: z.string(),
      title: z.string().optional(),
      description: z.string().optional(),
      statusId: z.string().optional(),
      priority: priority.nullable().optional(),
      dueDate: z.union([z.string(), z.number(), z.null()]).optional(),
    },
    run: (token, a) =>
      convex().mutation(api.admetosPeople.updateTask, {
        token,
        taskId: a.taskId as Id<"tasks">,
        title: a.title,
        description: a.description,
        statusId: a.statusId as Id<"listStatuses"> | undefined,
        priority: a.priority,
        dueDate: epochMs(a.dueDate),
      }),
  },
  {
    name: "comment_on_task",
    description: "Post a comment on a task, as you.",
    write: true,
    shape: { taskId: z.string(), body: z.string() },
    run: (token, a) =>
      convex().mutation(api.admetosPeople.commentOnTask, {
        token,
        taskId: a.taskId as Id<"tasks">,
        body: a.body,
      }),
  },
];

const personHandler = createMcpHandler(
  (server) => {
    for (const tool of PERSON_TOOLS) {
      server.registerTool(
        tool.name,
        {
          description: tool.description,
          inputSchema: tool.shape,
          // A person tool writes (creates, edits, comments) but never deletes: the manifest declares none of them destructive.
          annotations: tool.write
            ? { readOnlyHint: false, destructiveHint: false }
            : { readOnlyHint: true },
          _meta: {
            [META_SCOPES]: tool.write
              ? [ADMETOS_AGENT_WRITE_SCOPE]
              : [ADMETOS_AGENT_READ_SCOPE],
          },
        },
        async (args, extra) => {
          const token = extra.authInfo?.token;
          if (!token) {
            return {
              content: [{ type: "text" as const, text: "Error: not signed in" }],
              isError: true,
            };
          }
          try {
            const result = (await tool.run(token, args)) ?? { ok: true };
            return {
              content: [{ type: "text" as const, text: JSON.stringify(result) }],
            };
          } catch (err) {
            const message =
              err instanceof ConvexError
                ? typeof err.data === "string"
                  ? err.data
                  : JSON.stringify(err.data)
                : err instanceof Error
                  ? err.message
                  : String(err);
            return {
              content: [{ type: "text" as const, text: `Error: ${message}` }],
              isError: true,
            };
          }
        },
      );
    }
  },
  {
    serverInfo: { name: "operate", version: "1.0.0" },
    instructions:
      "You act in operate.to as the signed-in person, with exactly their access in one workspace. Call whoami first, then get_tree to find lists. Writes need the context:write scope.",
  },
  { basePath: "/api", disableSse: true, maxDuration: 60 },
);

/**
 * The person tools behind bearer auth: the bearer is the registered token.
 * Each tool hands Convex the token with the request's trace on it
 * (convex/_admetosTrace.ts; the MCP route set `traceparent`).
 */
export const personMcpHandler = withMcpAuth(
  personHandler,
  async (req, bearerToken) => {
    if (!bearerToken) return undefined;
    const token = withTrace(
      bearerToken,
      continueTrace(req.headers.get("traceparent")).traceId,
    );
    try {
      const me = await convex().query(api.admetosPeople.whoami, { token });
      return { token, clientId: me.userId, scopes: [] };
    } catch {
      return undefined;
    }
  },
  { required: true },
);
