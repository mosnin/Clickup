import { createHash, randomBytes } from "crypto";
import { PLAN_LEVELS } from "@/lib/plan-level";
import { createMcpHandler, withMcpAuth } from "mcp-handler";
import { ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ConvexHttpClient } from "convex/browser";
import type { FunctionReference } from "convex/server";
import { api } from "@convex/_generated/api";
import { ConvexError } from "convex/values";
import {
  toolAvailableForProfile,
  toolAnnotationsForProfile,
  toolDescriptionForProfile,
  type AnnotationProfile,
} from "@/lib/mcp-annotation-profile";
import { QUERY_VOCABULARY } from "@/lib/data-stream";
import { ALL_SHAPES } from "@/lib/panel";
import { STYLE_ENUMS } from "@/lib/component-style";
import { mcpWwwAuthenticate, oauthResource } from "@/lib/oauth-server";
import { applyMcpCors, applyOperateAuthorization } from "@/lib/oauth-slash";
import { admetosTokenGate, type AdmetosGate } from "@/lib/admetos/agent-token";
import {
  bodyTooLarge,
  cappedRequest,
  failureSource,
  MCP_BODY_CAP,
  rateLimited,
} from "@/lib/rate-limit";
import { continueTrace, logAdmetosRequest } from "@convex/_admetosBus";
import {
  isReceiptId,
  RECEIPT_ID_HEADER,
  withReceipt,
  withTrace,
} from "@convex/_admetosTrace";
import { personMcpHandler } from "@/lib/admetos/person-mcp";
import { DEPRECATED_TOOL_ALIASES } from "@/lib/mcp-tool-aliases";
import { CRITERION_KINDS, EVIDENCE_KINDS } from "@/lib/gate";
import {
  ADMETOS_SCOPES_META,
  admetosScopesFor,
  isIrreversible,
  targetArguments,
  toolDeclaration,
} from "@/lib/admetos/tool-policy";
// The Chat dashboard's agent surface (C6b). A separate application sharing one
// endpoint (D11), so its catalog lives in its own module and lands here in one
// line rather than growing this file by a twelfth of itself.
import {
  CHAT_AGENT_IDEMPOTENT_TOOLS,
  CHAT_AGENT_READ_TOOLS,
  CHAT_AGENT_TOOLS,
} from "@/lib/buzz/agent-chat-tools";
import { GENUI_TOOL_DESCRIPTION, MAX_PROGRAM } from "@/lib/genui";

// Hosted MCP server (Streamable HTTP) at POST /api/mcp.
//
// Any MCP-capable agent connects with just a URL and an agent API key
// (created on the Agents page):
//
//   { "url": "https://<app>/api/mcp",
//     "headers": { "Authorization": "Bearer cua_..." } }
//
// An Admetos agent token (ADR 0011) works in place of the key when the
// deployment is configured for it; see src/lib/admetos/agent-token.ts.
//
// Every tool is a thin adapter over the key-authenticated Convex functions
// in convex/agentApi.ts — authorization, validation, events, and webhooks
// all live server-side there. stdio-only clients can use the proxy in
// mcp/ (npx-runnable) which bridges stdio ↔ this endpoint.

// One client per warm lambda, not one per call.
//
// This used to construct a ConvexHttpClient on every invocation — the auth
// handler plus every tool call — which threw away the HTTP keep-alive pool
// each time and paid a fresh TLS handshake to Convex per request. An agent
// doing a normal task makes a dozen calls in a row; that is a dozen
// handshakes it does not need. The client holds no per-request state, so
// sharing it is safe: the API key travels as a function argument.
let sharedConvexClient: ConvexHttpClient | null = null;

function convexClient(): ConvexHttpClient {
  if (sharedConvexClient) return sharedConvexClient;
  const url = process.env.NEXT_PUBLIC_CONVEX_URL;
  if (!url) throw new Error("NEXT_PUBLIC_CONVEX_URL is not configured");
  sharedConvexClient = new ConvexHttpClient(url);
  return sharedConvexClient;
}

// The MCP boundary passes through JSON arguments; the Convex validators in
// agentApi.ts are the source of truth for shapes, so we erase the generated
// arg types here rather than re-declare 40 of them.
function asQuery(ref: unknown): FunctionReference<"query"> {
  return ref as FunctionReference<"query">;
}
function asMutation(ref: unknown): FunctionReference<"mutation"> {
  return ref as FunctionReference<"mutation">;
}
function asAction(ref: unknown): FunctionReference<"action"> {
  return ref as FunctionReference<"action">;
}

// ISO date string (or epoch ms) → epoch ms.
function ms(
  value: string | number | null | undefined,
): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === "number") return value;
  const t = new Date(value).getTime();
  if (Number.isNaN(t)) throw new Error(`Invalid date: ${value}`);
  return t;
}

const dateArg = z
  .union([z.string(), z.number()])
  .describe("ISO 8601 date/time or epoch milliseconds");
const nullableDateArg = z
  .union([z.string(), z.number(), z.null()])
  .describe("ISO 8601 date/time, epoch ms, or null to clear");

const priorityArg = z.enum(["urgent", "high", "normal", "low"]);
// The full ClickUp-parity custom-field type set. Kept in one place so
// create_custom_field and its docs can't drift from the Convex validator in
// convex/_customFields.ts.
const fieldTypeArg = z.enum([
  "text",
  "long_text",
  "number",
  "money",
  "dropdown",
  "labels",
  "date",
  "checkbox",
  "email",
  "phone",
  "url",
  "location",
  "rating",
  "progress",
  "people",
  "files",
  "relationship",
  "rollup",
  "formula",
  "voting",
]);

const fieldConfigArg = z
  .object({
    currency: z.string().optional().describe("money: ISO 4217, e.g. USD"),
    precision: z.number().optional().describe("number/money: 0–4 decimals"),
    min: z.number().optional(),
    max: z.number().optional(),
    ratingMax: z.number().optional().describe("rating: 2–10 stars (default 5)"),
    multiple: z
      .boolean()
      .optional()
      .describe("people/relationship: allow more than one entry"),
    relationListId: z
      .string()
      .optional()
      .describe("relationship: the list linked tasks must come from"),
    formula: z
      .string()
      .optional()
      .describe(
        'formula: arithmetic over other numeric fields, e.g. "{Hours} * {Rate}"',
      ),
    rollup: z
      .object({
        source: z.enum(["subtasks", "relationship"]),
        op: z.enum(["sum", "avg", "count"]),
        sourceFieldId: z
          .string()
          .optional()
          .describe("the numeric field being rolled up (not needed for count)"),
        relationFieldId: z
          .string()
          .optional()
          .describe('required when source is "relationship"'),
      })
      .optional(),
  })
  .describe("Per-type configuration; only the keys your type uses are read");

const checklistArg = z
  .array(
    z.object({
      id: z.string().describe("stable item id (any short unique string)"),
      text: z.string(),
      done: z.boolean(),
    }),
  )
  .describe("Full checklist (replaces the existing one)");

// Annotation hints surfaced to MCP clients on tools/list. Reads, overwrites,
// irreversible actions, and external side effects are classified independently;
// safely-retryable mutations also get idempotentHint.
// Built from the gate vocabulary, never retyped, so the tool can never offer
// a criterion or an evidence kind the gate would refuse.
const GATE_EVIDENCE_KINDS = EVIDENCE_KINDS.filter(
  (k): k is Exclude<(typeof EVIDENCE_KINDS)[number], "approval"> => k !== "approval",
) as [Exclude<(typeof EVIDENCE_KINDS)[number], "approval">, ...Exclude<(typeof EVIDENCE_KINDS)[number], "approval">[]];
const GATE_CRITERION_SCHEMA = z.object({
  id: z.string().describe("lowercase letters, digits, - or _"),
  kind: z.enum(CRITERION_KINDS),
  label: z.string().optional(),
  must: z.boolean().optional(),
  min: z.number().int().min(1).max(10).optional(),
  excludeAuthor: z.boolean().optional(),
  accepts: z.array(z.enum(GATE_EVIDENCE_KINDS)).optional(),
});

const READ_TOOLS = new Set([
  "brief",
  "read_gate",
  "list_processes",
  "get_process",
  "get_process_instance",
  "my_fleet",
  "read_plan",
  "find_decisions",
  "list_pages",
  "read_page",
  "get_project_updates",
  "list_open_revisions",
  "list_project_docs",
  "whoami",
  "list_wake_inbox",
  "get_tree",
  "list_statuses",
  "list_tasks",
  "get_task",
  "get_task_context",
  "list_context_packets",
  "get_context_packet",
  "search_tasks",
  "semantic_search",
  "list_comments",
  "list_my_mentions",
  "list_members",
  "list_sprints",
  "sprint_summary",
  "get_sprint_board",
  "get_sprint_planning",
  "get_roadmaps",
  "list_execution_plans",
  "get_execution_plan",
  "get_outcome_assurance",
  "get_execution_policy",
  "get_execution_readiness",
  "get_execution_control",
  "list_runs",
  "get_run",
  "list_scheduled_tasks",
  "list_events",
  "list_webhooks",
  "list_skills",
  "get_skill",
  "list_blueprints",
  "list_docs",
  "get_doc",
  "next_task",
  "list_channels",
  "read_channel",
  "list_reference_targets",
  "list_time_entries",
  "list_goals",
  "list_automations",
  "list_templates",
  "get_template",
  "list_starter_templates",
  "list_sprint_templates",
  "list_custom_fields",
  "get_task_fields",
  "list_checklist_templates",
  "get_portfolio",
  "get_task_network",
  "get_task_graph",
  "list_decisions_for_task",
  "list_milestones",
  "get_wallet",
  "buy_credits", // returns a payment challenge; charges nothing by itself
]);
const DESTRUCTIVE_TOOLS = new Set([
  "rename_project",
  "delete_task",
  "delete_scheduled_task",
  "delete_webhook",
  "delete_automation",
  "delete_comment",
  "delete_list",
  "delete_project",
  "delete_context_packet",
  "cancel_process_instance", // a canceled run cannot be resumed
  "detach_context_packet",
  "supersede_decision",
  "reorder_tasks",
  "update_task",
  "set_estimate",
  "complete_task",
  "claim_task",
  "release_task",
  "set_checklist",
  "remove_dependency",
  "mark_mention_read",
  "apply_sprint_template",
  "update_sprint",
  "set_sprint_capacity",
  "set_sprint_retrospective",
  "revise_execution_plan_context",
  "review_outcome_criterion",
  "reconcile_execution_plan",
  "dispatch_execution_wave",
  "remove_roadmap_phase",
  "update_roadmap_phase",
  "assign_project_to_phase",
  "assign_list_to_phase",
  "set_scheduled_task_enabled",
  "update_doc",
  "handoff_task",
  "start_run",
  "finish_run",
  "report_error",
  "set_goal_progress",
  "apply_template",
  "apply_starter_template",
  "set_task_field",
  "clear_task_field",
  "apply_checklist_template",
  "update_comment",
  "resolve_comment",
  "settle_payment",
  "rename_list",
  "update_list_meta",
  "reorder_lists",
  "move_list",
  "reorder_projects",
  "delete_milestone",
  "update_milestone",
  "set_task_milestone",
]);
const OPEN_WORLD_TOOLS = new Set([
  // Delivers future workspace events to a user-supplied external endpoint.
  "register_webhook",
  // Completes a payment through the configured external payment rail.
  "settle_payment",
]);
const IDEMPOTENT_TOOLS = new Set([
  "write_page",
  "address_revision",
  "write_project_doc",
  "create_execution_plan",
  "revise_execution_plan_context",
  "dispatch_execution_wave",
  "reconcile_execution_plan",
  "heartbeat",
  "set_focus",
  "propose_screen",
  "propose_panel", // a newer proposal replaces this agent's previous one
  "retract_plan_node", // retracting an already-retracted node is a no-op
  "emit_run_event",
  "acknowledge_wake",
  "acknowledge_task_context",
  "update_task",
  "set_estimate",
  "complete_task",
  "set_checklist",
  "add_dependency",
  "remove_dependency",
  "release_task",
  "mark_mention_read",
  "update_sprint",
  "set_sprint_capacity",
  "set_sprint_retrospective",
  "assign_project_to_phase",
  "assign_list_to_phase",
  "rename_list",
  "update_list_meta",
  "update_project_meta",
  "reorder_lists",
  "move_list",
  "rename_project",
  "reorder_projects",
  "reorder_tasks",
  "update_roadmap_phase",
  "update_milestone",
  "set_task_milestone",
  "set_scheduled_task_enabled",
  "update_doc",
  "set_goal_progress",
  "set_task_field",
  "clear_task_field",
  "update_comment",
  "resolve_comment",
  "create_channel", // create-by-name returns the existing channel
  "mark_channel_read", // moving a read cursor to now is safely repeatable
  "set_channel_topic",
  "pin_page", // setting a flag to a given value is safely repeatable
]);

function titleFor(name: string): string {
  if (name === "whoami") return "Who am I?";
  const words = name.split("_").join(" ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function annotationsFor(
  name: string,
  profile: AnnotationProfile,
): ToolAnnotations {
  if (profile === "admetos") {
    // An Admetos principal reads the same facts the gateway was given in the
    // manifest (src/lib/admetos/tool-policy.ts), not a directory's reading.
    const declared = toolDeclaration(name);
    return toolAnnotationsForProfile(
      {
        title: titleFor(name),
        readOnly: declared.effect === "read",
        openWorld: declared.effect === "external",
        destructive: isIrreversible(declared),
        idempotent: IDEMPOTENT_TOOLS.has(name),
      },
      profile,
    );
  }
  const readOnly = READ_TOOLS.has(name);
  return toolAnnotationsForProfile(
    {
      title: titleFor(name),
      readOnly,
      openWorld: OPEN_WORLD_TOOLS.has(name),
      destructive: DESTRUCTIVE_TOOLS.has(name),
      idempotent: IDEMPOTENT_TOOLS.has(name),
    },
    profile,
  );
}

function securitySchemesFor(name: string) {
  return [
    {
      type: "oauth2",
      scopes: READ_TOOLS.has(name)
        ? ["operate:read"]
        : ["operate:read", "operate:write"],
    },
  ];
}

type ToolDef = {
  name: string;
  description: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- zod raw shapes are heterogeneous by design
  shape: Record<string, any>;
  run: (
    client: ConvexHttpClient,
    apiKey: string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- validated by zod before reaching run()
    args: any,
  ) => Promise<unknown>;
};

/**
 * A panel definition, as an agent writes one.
 *
 * Every enum is read from the app's own vocabulary rather than retyped, so
 * the tool an agent sees can never offer a value the renderer would drop. A
 * hand-copied list here would be a third place the vocabulary lives, and the
 * one place nothing would notice going stale.
 *
 * Deliberately permissive about *absence*: everything but the source is
 * optional, because a definition is normalized on every read and a missing
 * key means "the default", not "invalid". The agent is choosing a question,
 * not filling in a form.
 */
const enumOf = (values: readonly string[]) =>
  z.enum(values as unknown as [string, ...string[]]);

const PANEL_DEFINITION = z.object({
  title: z.string().max(60).describe("what to call it on the screen"),
  query: z.object({
    from: enumOf(QUERY_VOCABULARY.sources),
    filter: z
      .object({
        status: enumOf(QUERY_VOCABULARY.statuses).optional(),
        assignee: enumOf(QUERY_VOCABULARY.assignees).optional(),
        due: enumOf(QUERY_VOCABULARY.dues).optional(),
        window: enumOf(QUERY_VOCABULARY.windows).optional(),
        priority: z.array(enumOf(QUERY_VOCABULARY.priorities)).optional(),
        blocked: z.boolean().optional(),
        needsApproval: z.boolean().optional(),
        search: z.string().max(64).optional(),
      })
      .optional(),
    dimension: enumOf(QUERY_VOCABULARY.dimensions)
      .optional()
      .describe("how records are grouped into bars or slices"),
    breakdown: enumOf(QUERY_VOCABULARY.dimensions)
      .optional()
      .describe("a second grouping — what makes a chart stacked"),
    measure: enumOf(QUERY_VOCABULARY.measures)
      .optional()
      .describe("how each group is reduced to a number"),
    sort: enumOf(QUERY_VOCABULARY.sorts).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  shape: enumOf(ALL_SHAPES).describe("how it is drawn"),
  fields: z
    .array(z.string())
    .optional()
    .describe("row fields, for the list/table/card shapes"),
  style: z
    .object({
      palette: enumOf(STYLE_ENUMS.palette).optional(),
      frame: enumOf(STYLE_ENUMS.frame).optional(),
      fill: enumOf(STYLE_ENUMS.fill).optional(),
      grid: enumOf(STYLE_ENUMS.grid).optional(),
      axes: enumOf(STYLE_ENUMS.axes).optional(),
      dataLabels: enumOf(STYLE_ENUMS.dataLabels).optional(),
      barShape: enumOf(STYLE_ENUMS.barShape).optional(),
      curve: enumOf(STYLE_ENUMS.curve).optional(),
    })
    .optional()
    .describe(
      "the look this panel carries. Sits under the reader's own overrides, so it is a suggestion about drawing rather than a change to their dashboard.",
    ),
  caption: z.string().max(140).optional(),
});

const TOOLS: ToolDef[] = [
  // ── Identity & presence ──────────────────────────────────────────
  {
    name: "whoami",
    description:
      "Who am I? Returns this agent's id, name, and scope (personal space or workspace). Call once at session start; use the returned ids when other tools need them. Also returns your role, allowed lists, remaining daily budget, and billing status — check it to know your limits before you hit them.",
    shape: {},
    run: (c, k) => c.query(asQuery(api.agentApi.whoami), { apiKey: k }),
  },
  {
    name: "list_wake_inbox",
    description:
      "Recover pending notifications at startup and after reconnecting. Pass pageSize to read oldest first as {deliveries, nextCursor}. Store each deliveryId before acknowledge_wake. After handling the page, pass nextCursor as cursor until null. Start a new pass for later arrivals. With no arguments, returns the newest 50 as an array.",
    shape: {
      pageSize: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("Number of deliveries in a recovery page, from 1 to 50."),
      cursor: z
        .string()
        .min(1)
        .max(4096)
        .optional()
        .describe(
          "Resume this agent's current pass with the previous nextCursor.",
        ),
    },
    run: (c, k, { pageSize, cursor }) =>
      pageSize === undefined && cursor === undefined
        ? c.query(asQuery(api.agentApi.listWakeInbox), { apiKey: k })
        : c.query(asQuery(api.agentApi.listWakeInboxPage), {
            apiKey: k,
            pageSize,
            cursor,
          }),
  },
  {
    name: "heartbeat",
    description:
      "Presence ping shown live on the humans' Agents page. Call every few minutes while working. Set statusText to a short 'what I'm doing right now' line and currentTaskId to the task you're on (null to clear).",
    shape: {
      statusText: z.string().max(200).optional(),
      currentTaskId: z.string().nullable().optional(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.heartbeat), { apiKey: k, ...a }),
  },
  {
    name: "emit_run_event",
    description:
      "Stream my run's progress so humans watching the task see it unfold live. AG-UI-shaped: step_started/step_finished/step_failed build a checklist of chapters (stable step.key, human title); narration replaces my one-line 'what I am doing right now' sentence; state_snapshot/state_delta maintain a small object of live numbers (tests passed, files changed) the UI renders as they move. Call between start_run and finish_run. Presence-budget exempt. Steps are chapters, not tokens — a run tells its story in at most 50.",
    shape: {
      runId: z.string(),
      type: z.enum([
        "step_started",
        "step_finished",
        "step_failed",
        "narration",
        "state_snapshot",
        "state_delta",
      ]),
      step: z
        .object({
          key: z.string().describe("stable id for this step within the run"),
          title: z.string().max(120).optional(),
          detail: z.string().max(200).optional(),
        })
        .optional(),
      text: z.string().max(280).optional().describe("narration text"),
      state: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("small object; in a delta, null deletes a key"),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.emitRunEvent), { apiKey: k, ...a }),
  },
  {
    name: "propose_screen",
    description:
      "Suggest a better arrangement of a project's screen — which panels, in what order, at what width — with a reason. Humans see it as a suggestion they can preview, accept, or dismiss; it NEVER changes anyone's screen by itself. Panel ids: about, progress, lists, status, owner, target-date, pages, notes, activity. A newer proposal replaces my previous pending one.",
    shape: {
      projectId: z.string(),
      layout: z.object({
        widgets: z.array(
          z.object({
            id: z.string(),
            span: z.union([z.literal(1), z.literal(2), z.literal(3)]),
          }),
        ),
      }),
      reason: z
        .string()
        .max(500)
        .describe("why this arrangement serves the current state of the work"),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.proposeScreen), { apiKey: k, ...a }),
  },
  {
    name: "propose_panel",
    description:
      "Suggest a panel this project's screen does not have — a question nobody is asking. I author the definition (what to show, how to draw it, what it looks like); a human previews it rendered against their real data and accepts or dismisses it. It NEVER appears on anyone's screen by itself. Use this when I notice something the screen cannot answer — 'nothing here shows what is blocked on you', 'there is no view of where the week's hours went'. A newer proposal replaces my previous pending one, so send the single panel I think is most missing.",
    shape: {
      projectId: z.string(),
      definition: PANEL_DEFINITION,
      reason: z
        .string()
        .max(500)
        .describe("what this panel answers that the screen currently cannot"),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.proposePanel), { apiKey: k, ...a }),
  },
  {
    name: "brief",
    description:
      "Everything I need to be useful in this workspace, in one call: what has already been SETTLED (accepted plan decisions — read these first, they are the difference between doing the work and relitigating it), what is still open and who has to settle it, and my own governance limits. Call this at session start, before next_task. Presence-budget exempt — knowing what is expected of me should never cost budget.",
    shape: {},
    run: (c, k) => c.query(asQuery(api.agentApi.brief), { apiKey: k }),
  },
  {
    name: "my_fleet",
    description:
      "The fleet I am allowed to run, if a human has granted me one: how many agents I may have, how many are live, what each is doing, and the ceiling every one of them is capped at. Returns null when I hold no grant — that is an answer, not an error. Check this before provision_agent so you know your headroom.",
    shape: {},
    run: (c, k) => c.query(asQuery(api.agentGrants.myFleet), { apiKey: k }),
  },
  {
    name: "provision_agent",
    description:
      "Create a worker agent under my fleet grant and return ITS OWN API key, once. Use this to scale out — one human approved the fleet, so no further approval is needed per agent. The governance you ask for is INTERSECTED with my grant's ceiling and can only ever be narrower, never wider: ask for what the worker actually needs. The returned key is shown once and never again; hand it to the runtime you are starting and do not log it. Fails when the fleet is at its limit or no human has granted me one.",
    shape: {
      name: z.string().max(80).describe("what to call this worker"),
      description: z.string().max(280).optional(),
      capabilities: z
        .array(z.string())
        .optional()
        .describe("normalized skill slugs used for task routing"),
      role: z
        .enum(["member", "readonly"])
        .optional()
        .describe("defaults to the grant's ceiling; readonly cannot mutate"),
      allowedListIds: z
        .array(z.string())
        .optional()
        .describe("fence this worker to specific lists"),
      dailyActionLimit: z
        .number()
        .optional()
        .describe("mutations/day; capped at the grant's ceiling"),
    },
    // The one tool whose key material is minted at the transport boundary
    // rather than in Convex, for the same reason the device grant does it:
    // a mutation has no CSPRNG, and the plaintext must never be stored.
    run: (c, k, a) => {
      const key = `cua_${randomBytes(24).toString("hex")}`;
      return c
        .mutation(asMutation(api.agentGrants.provisionAgent), {
          apiKey: k,
          ...a,
          keyHash: createHash("sha256").update(key).digest("hex"),
          keyPrefix: key.slice(0, 12),
        })
        .then((result) => ({ ...(result as object), api_key: key }));
    },
  },
  {
    name: "find_decisions",
    description:
      "Search settled decisions across EVERY project in my scope. A decision outlives the project it was made in, and the question is usually 'what did we decide about X' with no idea which project that was. Returns the question, what was decided, who signed it, and where.",
    shape: {
      search: z
        .string()
        .max(64)
        .optional()
        .describe("plain substring over the decision and its question"),
      limit: z.number().int().min(1).max(100).optional(),
    },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.findDecisions), { apiKey: k, ...a }),
  },
  {
    name: "read_plan",
    description:
      "Read the project's plan: the open questions, the options under each, the evidence for and against, and what has been settled. Read this BEFORE deliberating in chat — it is the state of the thinking, where a channel is only its transcript. Question states are derived: unexplored (nobody has answered), weighing (an option has nothing said about it), ready (every option argued, someone should decide), awaiting (a machine decided and a person must sign off), decided.",
    shape: { projectId: z.string() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.planRead), { apiKey: k, ...a }),
  },
  {
    name: "ask_question",
    description:
      "Raise something this project has not decided. Use this instead of saying 'I'm not sure whether to do A or B' in chat: a question is retrievable, a message is not. Set needsHuman when the call should be a person's — I can then offer options and evidence, but my decision will wait for them to sign off.",
    shape: {
      projectId: z.string(),
      body: z.string().max(600).describe("the question, in one sentence"),
      needsHuman: z.boolean().optional(),
      level: z
        .enum(PLAN_LEVELS)
        .optional()
        .describe(
          "strategic, tactical or operational (the default). I settle operational questions; above that my decision waits for a person, and strategy for an owner or admin",
        ),
      servesId: z
        .string()
        .optional()
        .describe("the decision one level up this question serves (find_decisions lists them with their level)"),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.planAsk), { apiKey: k, ...a }),
  },
  {
    name: "add_option",
    description:
      "Offer a candidate answer to a question. Options are what makes a question decidable — a question with none is one nobody has thought about, and shows that way.",
    shape: {
      questionId: z.string(),
      body: z.string().max(600).describe("the candidate answer"),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.planOption), { apiKey: k, ...a }),
  },
  {
    name: "add_evidence",
    description:
      "File something I actually learned, under the option it bears on, with which way it cuts. This is where a run's findings belong: 'the migration took 40 minutes on staging' is evidence, not a status update. A question is only ready to decide once every option has been argued, so this is what moves it there.",
    shape: {
      optionId: z.string(),
      body: z.string().max(600).describe("what I found"),
      stance: z.enum(["supports", "refutes", "neutral"]),
      ref: z
        .object({
          kind: z.enum(["task", "page", "list", "project", "run"]),
          id: z.string(),
        })
        .optional()
        .describe("the thing this came from, so a human can go and look"),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.planEvidence), { apiKey: k, ...a }),
  },
  {
    name: "decide",
    description:
      "Settle a question, naming the option chosen and why. On a question marked needsHuman this becomes a PROPOSAL and waits for a person — the reply's `accepted` field says which happened, so check it before acting on the decision.",
    shape: {
      questionId: z.string(),
      chosenOptionId: z.string().optional(),
      body: z.string().max(600).describe("what was decided and why"),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.planDecide), { apiKey: k, ...a }),
  },
  {
    name: "record_expectation",
    description:
      "Say what I expect a decision to change, in a form that can be checked. The number is read NOW by the server and compared at the horizon — I cannot supply a baseline, and this can only be done at decision time, because a baseline taken later already contains the effect. Use it whenever I settle something I have a view about: an agent whose claims get graded has a track record, which is a stronger signal than 'I finished the task'.",
    shape: {
      decisionId: z.string(),
      query: PANEL_DEFINITION.shape.query,
      direction: z
        .enum(["down", "up", "at_most", "at_least", "unchanged"])
        .describe("which way the number should move"),
      target: z
        .number()
        .optional()
        .describe("required for at_most / at_least; ignored otherwise"),
      dueAt: z.number().describe("epoch ms — when to check. Must be in the future."),
      note: z.string().max(200).optional(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.planExpect), { apiKey: k, ...a }),
  },
  {
    name: "retract_plan_node",
    description:
      "Take back something I wrote in the plan — an option that turned out to be impossible, evidence I got wrong. It stops counting toward the question's state and stays readable as history. I can only retract my own.",
    shape: { nodeId: z.string() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.planRetract), { apiKey: k, ...a }),
  },
  {
    name: "set_focus",
    description:
      "Announce which surface I am on, so humans watching that page/task see me there live. Reads cannot announce themselves (a query cannot write), so call this when you START studying something and again if what you are doing changes. Set editing:true while writing, and leaving:true when you move on. Presence-budget exempt.",
    shape: {
      surfaceType: z.enum(["page", "task", "list", "project", "space"]),
      surfaceId: z.string(),
      editing: z.boolean().optional(),
      detail: z
        .string()
        .max(120)
        .optional()
        .describe("what I am doing here, in my own words"),
      leaving: z.boolean().optional(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.setFocus), { apiKey: k, ...a }),
  },
  {
    name: "acknowledge_wake",
    description:
      "Confirm receipt of a wake from push or list_wake_inbox after saving its deliveryId. Only the first call returns firstAcknowledgment true. On replay, check existing work before resuming. A receipt does not claim a task or prove completion. Exempt from the action budget.",
    shape: {
      deliveryId: z
        .string()
        .describe("deliveryId from the inbox or signed wake body"),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.acknowledgeWakeDelivery), {
        apiKey: k,
        ...a,
      }),
  },

  // ── Structure ────────────────────────────────────────────────────
  {
    name: "get_tree",
    description:
      "The full structure of my scope: spaces → projects → lists, with ids. Start here to find where work lives.",
    shape: {},
    run: (c, k) => c.query(asQuery(api.agentApi.getTree), { apiKey: k }),
  },
  {
    name: "create_space",
    description:
      "Create a new top-level Space in my scope. Spaces own lists, optional projects, docs, whiteboards, and templates.",
    shape: { name: z.string() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.createSpace), { apiKey: k, ...a }),
  },
  {
    name: "create_project",
    description:
      "Create a Project inside a Space. A Project is the unit of work people name (\"the billing migration\"); Lists are the boards of tasks inside it. Pass roadmapId (and optionally phaseId) to place it on the roadmap in the same call — do that rather than creating projects and a roadmap separately, or you get two descriptions of the same work that reference nothing.",
    shape: {
      spaceId: z.string(),
      name: z.string(),
      description: z.string().optional(),
      targetDate: z.number().optional().describe("epoch ms"),
      roadmapId: z.string().optional(),
      phaseId: z
        .string()
        .optional()
        .describe("phase id from get_roadmaps; defaults to the first phase"),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.createProject), { apiKey: k, ...a }),
  },

  {
    name: "rename_project",
    description:
      "Rename a project. Fix your own typos — no human needed. projectId comes from get_tree.",
    shape: { projectId: z.string(), name: z.string() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.renameProject), { apiKey: k, ...a }),
  },
  {
    name: "delete_project",
    description:
      "Delete a project. This is a grouping change, NOT a content deletion: every list inside moves up to the parent space and keeps its tasks, statuses, fields, and history.",
    shape: { projectId: z.string() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.deleteProject), { apiKey: k, ...a }),
  },
  {
    name: "reorder_projects",
    description:
      "Reorder the projects inside one space. Pass the full desired order of project ids; ids that no longer live in this space are skipped. Project order is independent of list order.",
    shape: { spaceId: z.string(), orderedIds: z.array(z.string()) },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.reorderProjects), { apiKey: k, ...a }),
  },
  {
    name: "create_list",
    description:
      "Create a task list inside a space or project. Seeds default statuses (To Do / In Progress / Complete / Closed).",
    shape: {
      name: z.string(),
      parentType: z.enum(["space", "project"]),
      parentId: z.string(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.createList), { apiKey: k, ...a }),
  },
  {
    name: "rename_list",
    description: "Rename a list. Fix your own typos — no human needed.",
    shape: { listId: z.string(), name: z.string() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.renameList), { apiKey: k, ...a }),
  },
  {
    name: "update_list_meta",
    description:
      "Set a list's own intent: its description and attached SOP slug. null clears a field. A list is one board of tasks — health, owner, notes and target date describe the Project that owns it, so use update_project_meta for those.",
    shape: {
      listId: z.string(),
      description: z.string().nullable().optional(),
      sopSlug: z
        .string()
        .nullable()
        .optional()
        .describe("skill slug attached as this list's SOP"),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.updateListMeta), { apiKey: k, ...a }),
  },
  {
    name: "update_project_meta",
    description:
      "Report on a project: description, health (on_track/at_risk/off_track/paused), owner, target date, and freeform notes. null clears a field. This is how you tell humans a project has slipped without waiting to be asked — it drives the status chips on Home, the projects directory, and the roadmap.",
    shape: {
      projectId: z.string(),
      description: z.string().nullable().optional(),
      projectStatus: z
        .enum(["on_track", "at_risk", "off_track", "paused"])
        .nullable()
        .optional(),
      ownerActorId: z
        .string()
        .nullable()
        .optional()
        .describe("clerkId or agent id from list_members"),
      notes: z.string().nullable().optional(),
      targetDate: z.number().nullable().optional().describe("epoch ms"),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.updateProjectMeta), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "delete_list",
    description:
      "Delete a list and everything in it: tasks, comments, statuses, fields, automations, schedules. Irreversible — prefer rename_list for fixing mistakes. Goals tracking the list freeze at their current value.",
    shape: { listId: z.string() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.deleteList), { apiKey: k, ...a }),
  },
  {
    name: "reorder_lists",
    description:
      "Reorder the lists under one space or project. Pass the full desired order of list ids.",
    shape: {
      parentType: z.enum(["space", "project"]),
      parentId: z.string(),
      orderedIds: z.array(z.string()),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.reorderLists), { apiKey: k, ...a }),
  },
  {
    name: "move_list",
    description:
      "Regroup a list: into a project, back out to its space, or over to a sibling project. The destination must be in the same space as the list — a space is a visibility boundary, so crossing one is refused rather than silently changing who can see the tasks.",
    shape: {
      listId: z.string(),
      parentType: z.enum(["space", "project"]),
      parentId: z.string().describe("the destination space or project id"),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.moveList), { apiKey: k, ...a }),
  },
  {
    name: "list_statuses",
    description:
      "Workflow statuses of a list (id, name, category). Needed when setting a task's statusId directly.",
    shape: { listId: z.string() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.listStatusesForList), { apiKey: k, ...a }),
  },
  {
    name: "create_status",
    description:
      "Add a workflow status to a list (e.g. a 'QA' stage). category drives completion semantics: open, in_progress, complete, or closed.",
    shape: {
      listId: z.string(),
      name: z.string(),
      category: z.enum(["open", "in_progress", "complete", "closed"]),
      color: z
        .string()
        .optional()
        .describe("hex; defaults to the category's pastel"),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.createStatus), { apiKey: k, ...a }),
  },
  {
    name: "create_custom_field",
    description:
      "Add a custom field to a list. Types: text, long_text, number, money, dropdown, labels (multi-select), date, checkbox, email, phone, url, location, rating, progress, people, files, relationship, voting, plus the computed rollup and formula. dropdown/labels need options (id + label). money takes config.currency; rating config.ratingMax; number config.precision/min/max; relationship config.relationListId; formula config.formula (arithmetic over other numeric fields as {Field name}); rollup config.rollup ({ source, op, sourceFieldId, relationFieldId }). Set values with set_task_field.",
    shape: {
      listId: z.string(),
      name: z.string(),
      type: fieldTypeArg,
      options: z
        .array(
          z.object({
            id: z.string().describe("stable option id (any short string)"),
            label: z.string(),
            color: z.string().optional(),
          }),
        )
        .optional()
        .describe("dropdown and labels only"),
      config: fieldConfigArg.optional(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.createCustomField), {
        apiKey: k,
        ...a,
      }),
  },

  // ── Milestones ───────────────────────────────────────────────────
  {
    name: "list_milestones",
    description:
      "The dated checkpoints inside one list: name, targetDate, status, and derived progress (done/total of the tasks linked to each). Read this before planning dates — it is the list's internal timeline.",
    shape: { listId: z.string() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.listMilestones), { apiKey: k, ...a }),
  },
  {
    name: "create_milestone",
    description:
      "Add a dated checkpoint to a list (e.g. 'Beta cut', 'Design freeze'). Link tasks to it with set_task_milestone; its progress then derives from those tasks.",
    shape: {
      listId: z.string(),
      name: z.string(),
      description: z.string().optional(),
      targetDate: dateArg.optional(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.createMilestone), {
        apiKey: k,
        ...a,
        targetDate: ms(a.targetDate) ?? undefined,
      }),
  },
  {
    name: "update_milestone",
    description:
      "Rename a milestone, move its target date, edit its description, or mark it complete/open. null clears an optional field; omitted fields stay untouched.",
    shape: {
      milestoneId: z.string(),
      name: z.string().optional(),
      description: z.string().nullable().optional(),
      targetDate: nullableDateArg.optional(),
      status: z.enum(["open", "complete"]).optional(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.updateMilestone), {
        apiKey: k,
        ...a,
        targetDate: ms(a.targetDate),
      }),
  },
  {
    name: "delete_milestone",
    description:
      "Delete a milestone. Tasks linked to it are unlinked, never deleted.",
    shape: { milestoneId: z.string() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.deleteMilestone), { apiKey: k, ...a }),
  },
  {
    name: "set_task_milestone",
    description:
      "Put a task under one of its list's milestones, or pass milestoneId null to detach it. The milestone must belong to the task's own list.",
    shape: { taskId: z.string(), milestoneId: z.string().nullable() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.setTaskMilestone), {
        apiKey: k,
        ...a,
      }),
  },

  // ── Tasks ────────────────────────────────────────────────────────
  {
    name: "list_tasks",
    description:
      "List tasks. Filter by listId or sprintId, or omit both to sweep my whole scope. assignedToMe narrows to my assignments. Completed/closed tasks are hidden unless includeCompleted. Returns at most `limit` rows (default 100, max 500); long descriptions are truncated (descriptionTruncated: true) — get_task returns the full text.",
    shape: {
      listId: z.string().optional(),
      sprintId: z.string().optional(),
      assignedToMe: z.boolean().optional(),
      includeCompleted: z.boolean().optional(),
      limit: z
        .number()
        .optional()
        .describe("max results, default 100, max 500"),
    },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.listTasks), { apiKey: k, ...a }),
  },
  {
    name: "get_task_context",
    description:
      "Everything you need before touching a task, in ONE call: the readiness verdict, open revisions on it, operating decisions in force, attached context packets at their current versions, and how previous runs on it ended — returned in relevance order (worst-to-miss first, see `order`). Prefer this over assembling the same picture from get_task plus separate lookups; the ordering is the point, not the round trip. Pass tokenBudget to cap the size: readiness and open revisions are never trimmed, and anything dropped is NAMED in budget.omitted with its ids so you can ask for it back — a trimmed context is never silently presented as complete. `acknowledge` is the exact argument for acknowledge_task_context, built from the packets actually returned.",
    shape: { taskId: z.string(), tokenBudget: z.number().optional() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.getTaskContext), { apiKey: k, ...a }),
  },
  {
    name: "get_task",
    description:
      "Full detail of one task: status, checklist, dependencies, claim, claimPolicy, subtasks, comments, attachments, SOP, full attached contextPackets, and versioned operating decisions. claimPolicy \"required\" means writes to this task are REFUSED unless you hold a fresh claim — call claim_task before update_task or complete_task. contextReadiness says which packet versions this agent acknowledged; decisions show pending/no-change/rework-required impact reviews. Clear both gates before claiming, starting a run, reporting currentTaskId, or completing.",
    shape: { taskId: z.string() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.getTask), { apiKey: k, ...a }),
  },
  {
    name: "list_context_packets",
    description:
      "List the versioned source-of-truth briefs available in a list. Packets keep objectives, constraints, decisions, and references consistent across parallel tasks.",
    shape: { listId: z.string() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.listContextPackets), { apiKey: k, ...a }),
  },
  {
    name: "get_context_packet",
    description:
      "Read one context packet in full. Re-read when its version changes before continuing work based on it.",
    shape: { packetId: z.string() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.getContextPacket), { apiKey: k, ...a }),
  },
  {
    name: "create_context_packet",
    description:
      "Create a versioned source-of-truth brief for a list and optionally attach it to many tasks atomically. Use markdown sections such as Objective, Constraints, Decisions, References, and Open Questions.",
    shape: {
      listId: z.string(),
      title: z.string(),
      summary: z.string().optional(),
      content: z.string(),
      taskIds: z.array(z.string()).max(100).optional(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.createContextPacket), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "update_context_packet",
    description:
      "Update a context packet. Every material change increments its version so agents can detect stale context instead of silently diverging.",
    shape: {
      packetId: z.string(),
      title: z.string().optional(),
      summary: z.string().nullable().optional(),
      content: z.string().optional(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.updateContextPacket), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "acknowledge_task_context",
    description:
      "Prove that I loaded the complete current context bundle for a task. First call get_task, read every contextPacket, then send every packetId + exact version here. Required before claim_task, start_run, heartbeat(currentTaskId), or completion whenever context is attached; any later packet update makes the receipt stale automatically.",
    shape: {
      taskId: z.string(),
      packets: z.array(
        z.object({
          packetId: z.string(),
          version: z.number(),
        }),
      ),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.acknowledgeTaskContext), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "attach_context_packet",
    description:
      "Attach one list context packet to up to 100 tasks. get_task then returns the full packet to every assigned agent.",
    shape: {
      packetId: z.string(),
      taskIds: z.array(z.string()).min(1).max(100),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.attachContextPacket), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "detach_context_packet",
    description:
      "Detach context that no longer applies to a task. The packet remains available to its other tasks.",
    shape: { packetId: z.string(), taskId: z.string() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.detachContextPacket), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "delete_context_packet",
    description:
      "Permanently retire a list context packet and detach it from every task. Use only when the source itself is obsolete, not when it merely stops applying to one task.",
    shape: { packetId: z.string() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.deleteContextPacket), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "list_decisions_for_task",
    description:
      "Read every operating decision that affected a task, including superseded versions, rationale, linked context, and the task's pending/no-change/rework-required/resolved assessment. Pending or rework-required impacts block execution.",
    shape: { taskId: z.string() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.listDecisionsForTask), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "create_decision",
    description:
      "Record a new immutable operating decision for a list and mark the named tasks as needing impact review. key is a stable machine-readable name such as launch.region. Optionally link a context packet: it is attached to impacted tasks and version-bumped so prior agent acknowledgements become stale.",
    shape: {
      listId: z.string(),
      key: z.string().max(80),
      title: z.string().max(160),
      statement: z.string().max(5000),
      rationale: z.string().max(5000),
      contextPacketId: z.string().optional(),
      taskIds: z.array(z.string()).max(100),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.createDecision), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "supersede_decision",
    description:
      "Replace the current active decision with an immutable next version. The previous wording remains auditable; every previously impacted task plus optional new taskIds returns to pending review, and linked context becomes stale.",
    shape: {
      decisionId: z.string(),
      title: z.string().max(160).optional(),
      statement: z.string().max(5000),
      rationale: z.string().max(5000),
      taskIds: z.array(z.string()).max(100).optional(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.supersedeDecision), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "assess_decision_impact",
    description:
      "Assess how one decision version affects one task. no_change clears the gate; rework_required keeps execution blocked and requires a note; resolved clears a prior rework requirement after the task has been updated.",
    shape: {
      impactId: z.string(),
      status: z.enum(["no_change", "rework_required", "resolved"]),
      note: z.string().max(2000).optional(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.assessDecisionImpact), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "create_task",
    description:
      "Create a task. assigneeIds may mix human ids and agent ids (from list_members). requiredCapabilities is an explicit execution contract; an agent missing any requirement cannot be assigned or claim it. checklist seeds acceptance criteria.",
    shape: {
      listId: z.string(),
      title: z.string(),
      description: z.string().optional(),
      statusId: z.string().optional(),
      priority: priorityArg.optional(),
      startDate: dateArg.optional(),
      dueDate: dateArg.optional(),
      assigneeIds: z.array(z.string()).optional(),
      requiredCapabilities: z.array(z.string().max(40)).max(10).optional(),
      parentTaskId: z.string().optional().describe("makes this a subtask"),
      recurrence: z.enum(["daily", "weekly", "monthly"]).optional(),
      sprintId: z.string().optional(),
      checklist: checklistArg.optional(),
      requiresApproval: z
        .boolean()
        .optional()
        .describe("gate completion behind human approval"),
      estimatePoints: z
        .number()
        .optional()
        .describe("story points / sizing for sprint planning"),
      milestone: z
        .boolean()
        .optional()
        .describe("flag as a milestone on the Gantt/roadmap"),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.createTask), {
        apiKey: k,
        ...a,
        startDate: ms(a.startDate) ?? undefined,
        dueDate: ms(a.dueDate) ?? undefined,
      }),
  },
  {
    name: "create_tasks",
    description:
      "Create up to 50 tasks in ONE call — a whole plan-slice with inline subtasks and dependencies, instead of N create_task round-trips. Give specs a `ref` (any short handle); later specs nest under one with parentRef, and any spec can block on others with dependsOn (refs from this batch or existing task ids). Counts as one action against your budget.",
    shape: {
      listId: z.string(),
      tasks: z
        .array(
          z.object({
            ref: z
              .string()
              .optional()
              .describe("handle other specs reference; unique in the batch"),
            title: z.string(),
            description: z.string().optional(),
            statusId: z.string().optional(),
            priority: priorityArg.optional(),
            startDate: dateArg.optional(),
            dueDate: dateArg.optional(),
            assigneeIds: z.array(z.string()).optional(),
            requiredCapabilities: z
              .array(z.string().max(40))
              .max(10)
              .optional(),
            parentRef: z
              .string()
              .optional()
              .describe("ref of an EARLIER spec — makes this its subtask"),
            parentTaskId: z
              .string()
              .optional()
              .describe("existing task id to nest under"),
            dependsOn: z
              .array(z.string())
              .optional()
              .describe("refs from this batch or existing task ids"),
            sprintId: z.string().optional(),
            checklist: checklistArg.optional(),
            requiresApproval: z.boolean().optional(),
            estimatePoints: z.number().optional(),
            milestone: z.boolean().optional(),
          }),
        )
        .max(50),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.createTasks), {
        apiKey: k,
        listId: a.listId,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- validated by zod above
        tasks: a.tasks.map((t: any) => ({
          ...t,
          startDate: ms(t.startDate) ?? undefined,
          dueDate: ms(t.dueDate) ?? undefined,
        })),
      }),
  },
  {
    name: "reorder_tasks",
    description:
      "Set the manual order of a list's top-level tasks ('do these in this order' without abusing dependencies). Pass the full desired order of task ids; position round-trips through list_tasks/get_task.",
    shape: { listId: z.string(), orderedIds: z.array(z.string()) },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.reorderTasks), { apiKey: k, ...a }),
  },
  {
    name: "update_task",
    description:
      "Update any task fields. Completing via statusId fails while open blockers exist. sprintId/dates accept null to clear.",
    shape: {
      taskId: z.string(), runId: z.string().optional().describe("Current run ID for a dispatched retry."),
      title: z.string().optional(),
      description: z.string().optional(),
      statusId: z.string().optional(),
      priority: priorityArg.optional(),
      startDate: nullableDateArg.optional(),
      dueDate: nullableDateArg.optional(),
      assigneeIds: z.array(z.string()).optional(),
      requiredCapabilities: z.array(z.string().max(40)).max(10).optional(),
      recurrence: z.enum(["daily", "weekly", "monthly"]).nullable().optional(),
      sprintId: z.string().nullable().optional(),
      blockedByTaskIds: z.array(z.string()).optional(),
      checklist: checklistArg.optional(),
      requiresApproval: z
        .boolean()
        .optional()
        .describe(
          "true = gate completion behind human approval (only a human can set false)",
        ),
      estimatePoints: z
        .number()
        .nullable()
        .optional()
        .describe("story points / sizing; null clears it"),
      milestone: z.boolean().optional(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.updateTask), {
        apiKey: k,
        ...a,
        startDate: ms(a.startDate),
        dueDate: ms(a.dueDate),
      }),
  },
  {
    name: "set_estimate",
    description:
      "Set (or clear with null) a task's estimatePoints. Thin shortcut over update_task for the common case of sizing during planning.",
    shape: { taskId: z.string(), points: z.number().nullable() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.setEstimate), { apiKey: k, ...a }),
  },
  {
    name: "complete_task",
    description:
      "Mark a task complete (moves it to the list's Complete status, releases my claim, triggers recurrence/automations). Fails if blockers are open or attached context changed since I acknowledged it. If the task is behind a human approval gate this does NOT fail: the completion is recorded and returns {applied:false, pending:true} — the task is not complete, do not call this again for it, pick up other work, and you will only be notified (a wake with sourceKind effect_decided) if a human sends it back. Always pass note: it is what the approver reads instead of re-doing your work to find out what you did.",
    shape: { taskId: z.string(), runId: z.string().optional().describe("Successful run ID from start_run. Required on a dispatched retry."), note: z.string().optional() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.completeTask), { apiKey: k, ...a }),
  },
  {
    name: "request_approval",
    description:
      "My work on a gated task is done, ask a human to sign off. Requires the task's current context to be acknowledged, raises the approval gate if needed, emits task.approval_requested, and emails a responsible human. Wait for the task.approved event (or poll get_task) before complete_task.",
    shape: {
      taskId: z.string(), runId: z.string().optional().describe("Successful run ID from start_run. Required on a dispatched retry."),
      note: z.string().optional().describe("what to review / where to look"),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.requestApproval), { apiKey: k, ...a }),
  },
  {
    name: "read_gate",
    description:
      "What stands between a task and the columns ahead of it. Each gate lists its criteria (approvals, evidence, checklist, dependencies) with state missing, claimed, verified, failed or stale, plus who verified what and one sentence on what is still outstanding. Also reports the task's approval gate. Read this when a move is refused.",
    shape: { taskId: z.string() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.readGate), { apiKey: k, ...a }),
  },
  {
    name: "request_gate",
    description:
      "Ask for the gate on a column for this task: the column's own gate if it has one (omit criteria), or raise one where it has none (title plus 1 to 12 criteria). A person is told and decides it; you can never decide, waive or remove a gate. After a Rework verdict, calling this again opens a new round.",
    shape: {
      taskId: z.string(), runId: z.string().optional().describe("Successful run ID from start_run. Required on a dispatched retry."),
      statusId: z.string().describe("the column the task is trying to enter"),
      title: z.string().optional().describe("only when raising a new gate"),
      criteria: z
        .array(GATE_CRITERION_SCHEMA)
        .min(1)
        .max(12)
        .optional()
        .describe("only when raising a new gate"),
      note: z.string().optional().describe("what the person should look at"),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.requestGate), { apiKey: k, ...a }),
  },
  {
    name: "attach_evidence",
    description:
      "Put evidence forward for one evidence criterion of a gate (a pull request, a check run, a test report, a document, a demo, a review). It counts only after somebody else verifies it: a person for demos and reviews, the source itself for check runs and deployments. You cannot verify evidence, yours or anyone's. Pass replaces to supersede your earlier evidence on the same criterion.",
    shape: {
      taskId: z.string(),
      statusId: z.string(),
      criterionId: z.string(),
      kind: z.enum(GATE_EVIDENCE_KINDS),
      url: z.string().optional(),
      note: z.string().optional(),
      result: z.enum(["pass", "fail"]).optional(),
      replaces: z.string().optional().describe("an evidence id this one supersedes"),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.attachEvidence), { apiKey: k, ...a }),
  },
  {
    name: "list_processes",
    description:
      "The processes that live in a list: recurring operations (month-end close, onboarding, a weekly review) as an ordered set of steps, with the Pipes system each came from when it has one.",
    shape: { listId: z.string() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.listProcesses), { apiKey: k, ...a }),
  },
  {
    name: "get_process",
    description:
      "One process: its steps, each step's gate, its Pipes source and version, and its latest runs with how many steps each has finished.",
    shape: { processId: z.string() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.getProcess), { apiKey: k, ...a }),
  },
  {
    name: "create_process",
    description:
      "Define a process in a list: 1 to 30 ordered steps. A step may carry a gate (title plus 1 to 12 criteria), raised on the step's task on its way into the list's done column and decided by a person. sourceUrn names the Pipes system it came from (urn:admetos:pipes:<kind>:<id>), with sourceVersion; it is stored as a link only. Returns the process id.",
    shape: {
      listId: z.string(),
      name: z.string(),
      description: z.string().optional(),
      steps: z
        .array(
          z.object({
            title: z.string(),
            description: z.string().optional(),
            gate: z
              .object({
                title: z.string(),
                criteria: z.array(GATE_CRITERION_SCHEMA).min(1).max(12),
              })
              .optional(),
          }),
        )
        .min(1)
        .max(30),
      sourceUrn: z.string().optional(),
      sourceVersion: z.string().optional(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.createProcess), { apiKey: k, ...a }),
  },
  {
    name: "update_process",
    description:
      "Change a process: its name, description, steps, or the Pipes version it follows. What you give replaces what was there; runs already started keep the steps they began with.",
    shape: {
      processId: z.string(),
      name: z.string().optional(),
      description: z.string().optional(),
      steps: z
        .array(
          z.object({
            title: z.string(),
            description: z.string().optional(),
            gate: z
              .object({
                title: z.string(),
                criteria: z.array(GATE_CRITERION_SCHEMA).min(1).max(12),
              })
              .optional(),
          }),
        )
        .min(1)
        .max(30)
        .optional(),
      sourceUrn: z.string().optional(),
      sourceVersion: z.string().optional(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.updateProcess), { apiKey: k, ...a }),
  },
  {
    name: "delete_process",
    description:
      "Delete a process definition. Refused while one of its runs is in progress; finished runs and their tasks stay.",
    shape: { processId: z.string() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.deleteProcess), { apiKey: k, ...a }),
  },
  {
    name: "start_process",
    description:
      "Start a run of a process: each step becomes a task in the process's list, each waiting on the step before it, with the step's gate raised. Returns the run id; get_process_instance shows its steps.",
    shape: {
      processId: z.string(),
      title: z.string().optional().describe("this run's name, e.g. the month it closes"),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.startProcess), { apiKey: k, ...a }),
  },
  {
    name: "get_process_instance",
    description:
      "One run of a process: running, completed or canceled, and each step's task and status. A run completes when its last step does.",
    shape: { instanceId: z.string() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.getProcessInstance), { apiKey: k, ...a }),
  },
  {
    name: "cancel_process_instance",
    description:
      "Stop a run: its unfinished steps are closed (never approved) and the run is marked canceled. It cannot be resumed; start a new run instead.",
    shape: { instanceId: z.string() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.cancelProcessInstance), { apiKey: k, ...a }),
  },
  {
    name: "delete_task",
    description:
      "Delete a task (and its subtasks). Prefer completing over deleting.",
    shape: { taskId: z.string(), runId: z.string().optional().describe("Current run ID for a dispatched retry.") },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.deleteTask), { apiKey: k, ...a }),
  },
  {
    name: "claim_task",
    description:
      "Claim a task before working on it so other agents don't duplicate the work. Fails if another actor holds a fresh claim or attached context is unread/stale; call get_task then acknowledge_task_context first. Claims expire after 60 min.",
    shape: { taskId: z.string() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.claimTask), { apiKey: k, ...a }),
  },
  {
    name: "release_task",
    description:
      "Release my claim on a task (e.g. when handing off or pausing).",
    shape: { taskId: z.string(), runId: z.string().optional().describe("Current run ID for a dispatched retry."), generation: z.number().int().positive().optional().describe("Attempt number from the wake for a release before start_run.") },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.releaseTask), { apiKey: k, ...a }),
  },
  {
    name: "set_checklist",
    description:
      "Replace a task's checklist (acceptance criteria). Read it with get_task first, then send the full updated list to tick items.",
    shape: { taskId: z.string(), items: checklistArg },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.setChecklist), { apiKey: k, ...a }),
  },
  {
    name: "add_dependency",
    description: "Mark taskId as blocked by blockedByTaskId.",
    shape: { taskId: z.string(), blockedByTaskId: z.string() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.addDependency), { apiKey: k, ...a }),
  },
  {
    name: "remove_dependency",
    description: "Remove a blocked-by dependency from a task.",
    shape: { taskId: z.string(), blockedByTaskId: z.string() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.removeDependency), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "search_tasks",
    description:
      "Keyword search over task titles/descriptions in my scope. For semantic search use semantic_search.",
    shape: { query: z.string(), limit: z.number().optional() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.searchTasks), { apiKey: k, ...a }),
  },
  {
    name: "semantic_search",
    description:
      "Semantic (embedding) search over tasks, docs, pages and DELIBERATION (channel messages and task comments) in my scope. Pass kinds to narrow — kinds:[\"message\"] answers \"has anyone argued about this before\", which is a different question from \"where is the spec\" and was previously unanswerable because messages were not indexed. Long messages only: short ones carry nothing a search can recover. Returns raw matching sources; requires the deployment to have AI configured, otherwise configured=false.",
    shape: {
      query: z.string(),
      kinds: z
        .array(z.enum(["doc", "task", "page", "message"]))
        .optional()
        .describe("restrict results to these kinds"),
    },
    run: (c, k, a) =>
      c.action(asAction(api.agentAi.search), { apiKey: k, ...a }),
  },

  // ── Comments & mentions ──────────────────────────────────────────
  {
    name: "list_comments",
    description:
      "Comments/chat under a task, space, workspace, or channel (workspace = team chat). Returns the newest 100.",
    shape: {
      parentType: z.enum(["task", "space", "workspace", "channel"]),
      parentId: z.string(),
    },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.listComments), { apiKey: k, ...a }),
  },
  {
    name: "add_comment",
    description:
      "Post a comment (task) or chat message (workspace/channel). Three inline tokens work in the body: @[Name](id) mentions someone (also list the id in mentionIds so they're notified), #[Label](kind:id) references a project/list/task/page/sprint/goal (see list_reference_targets — this renders as a working link and comes back to you as structured refs), and [[Page title]] names a page.",
    shape: {
      parentType: z.enum(["task", "space", "workspace", "channel"]),
      parentId: z.string(),
      body: z.string(),
      parentMessageId: z.string().optional().describe("reply to this message"),
      mentionIds: z.array(z.string()).optional(),
      ui: z.string().max(MAX_PROGRAM).optional().describe(GENUI_TOOL_DESCRIPTION),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.addComment), { apiKey: k, ...a }),
  },
  {
    name: "list_my_mentions",
    description:
      "My inbox: every comment that @mentioned me. Poll with unreadOnly=true to find new requests addressed to me.",
    shape: { unreadOnly: z.boolean().optional() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.listMyMentions), { apiKey: k, ...a }),
  },
  {
    name: "mark_mention_read",
    description: "Mark one of my mentions as read after handling it.",
    shape: { mentionId: z.string() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.markMentionRead), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "list_members",
    description:
      "Everyone in my scope, humans and agents, with ids usable in assigneeIds/mentionIds. Agents include lastSeenAt, lastConnectedAt, and lastHeartbeatAt as separate live signals, plus role, capabilities, concurrency ceiling, and current task for safe routing.",
    shape: {},
    run: (c, k) => c.query(asQuery(api.agentApi.listMembers), { apiKey: k }),
  },

  // ── Sprints ──────────────────────────────────────────────────────
  {
    name: "create_sprint",
    description:
      "Create a sprint (workspace-scoped timebox). Pull tasks in via update_task's sprintId.",
    shape: {
      name: z.string(),
      goal: z.string().optional(),
      startDate: dateArg,
      endDate: dateArg,
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.createSprint), {
        apiKey: k,
        ...a,
        startDate: ms(a.startDate),
        endDate: ms(a.endDate),
      }),
  },
  {
    name: "list_sprints",
    description:
      "All sprints in my workspace, newest first (each row's id field is sprintId). Requires a workspace-scoped agent — personal-space agents have no workspace to hold sprints.",
    shape: {},
    run: (c, k) => c.query(asQuery(api.agentApi.listSprints), { apiKey: k }),
  },
  {
    name: "list_sprint_templates",
    description:
      "Built-in sprint playbooks: each carries a length, a goal template, ceremonies, and starter tasks with estimates and acceptance criteria. Returns the catalog plus its category/complexity/use-case facets. Workspace-scoped agents only.",
    shape: {},
    run: (c, k) =>
      c.query(asQuery(api.agentApi.listSprintTemplates), { apiKey: k }),
  },
  {
    name: "apply_sprint_template",
    description:
      "Create a sprint from a template slug (list_sprint_templates). endDate is derived from the template's length. Pass listId to also materialize its ceremonies and starter tasks into that list, already attached to the sprint and with due dates clamped to the sprint window; omit it to get the timebox alone and place the work yourself. Optional name overrides the template's. Workspace-scoped agents only; the destination list must be one you're allowed to touch.",
    shape: {
      slug: z.string(),
      startDate: dateArg,
      listId: z.string().optional(),
      name: z.string().optional(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.applySprintTemplate), {
        apiKey: k,
        ...a,
        startDate: ms(a.startDate),
      }),
  },
  {
    name: "update_sprint",
    description:
      "Update a sprint. Setting status to 'active' starts it, 'complete' closes it (both emit events).",
    shape: {
      sprintId: z.string(),
      name: z.string().optional(),
      goal: z.string().optional(),
      startDate: dateArg.optional(),
      endDate: dateArg.optional(),
      status: z.enum(["planned", "active", "complete"]).optional(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.updateSprint), {
        apiKey: k,
        ...a,
        startDate: ms(a.startDate) ?? undefined,
        endDate: ms(a.endDate) ?? undefined,
      }),
  },
  {
    name: "sprint_summary",
    description:
      "Sprint rollup: totals by status category, per-assignee counts, and every task with its state. Use for standups and progress reports.",
    shape: { sprintId: z.string() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.sprintSummary), { apiKey: k, ...a }),
  },
  {
    name: "set_sprint_capacity",
    description:
      "Set (or clear with null) a sprint's capacityPoints, the team's committed-points ceiling for planning.",
    shape: { sprintId: z.string(), points: z.number().nullable() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.setSprintCapacity), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "set_sprint_retrospective",
    description:
      "Write (or overwrite) a sprint's retrospective notes. Do this after the sprint completes.",
    shape: { sprintId: z.string(), text: z.string() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.setSprintRetrospective), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "get_sprint_board",
    description:
      "Board view of one sprint: every task in it with list, status, assignees, estimatePoints, milestone flag, and open-blocker count. Use to render or reason about a Kanban-style sprint board.",
    shape: { sprintId: z.string() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.getSprintBoard), { apiKey: k, ...a }),
  },
  {
    name: "get_sprint_planning",
    description:
      "Planning view for one sprint: the sprint itself (capacityPoints, retrospective, goal, dates, status), what's already committed (with a points total and an unestimated count), and up to 100 open backlog tasks not yet in the sprint. Use to propose what to pull in and flag over/under-capacity.",
    shape: { sprintId: z.string() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.getSprintPlanning), { apiKey: k, ...a }),
  },

  // ── Roadmaps ─────────────────────────────────────────────────────
  {
    name: "get_execution_policy",
    description:
      "Read the owner-controlled workspace execution policy. Returns supervised or bounded_autonomous mode, the active policy version, autonomous plan-size ceiling, per-wave task ceiling, and rolling 24-hour dispatch limit. Call before compiling or dispatching a plan; agents cannot change this policy.",
    shape: {},
    run: (c, k) =>
      c.query(asQuery(api.agentApi.getExecutionPolicy), { apiKey: k }),
  },
  {
    name: "create_execution_plan",
    description:
      "Atomically compile one conversation/brief into an auditable execution system inside one Space: a phased roadmap, 1-12 workstreams materialized as Lists, up to 100 tasks/subtasks, cross-workstream dependencies, assignments, and a versioned operating brief attached to every task. The input field remains projects for backward compatibility, but each entry is a workstream that creates one List—not another container. The immutable manifest preserves source context, success criteria, assumptions, open questions, every generated id, and its authorization source. Supervised workspaces start plans pending owner/admin review. Bounded-autonomous workspaces may policy-authorize plans only when they fit the plan-size ceiling, contain no open questions, and contain no approval-gated tasks. Reuse the same idempotencyKey to retry safely; changing the plan requires a new key. All refs are local handles: dependencies within a workstream use task refs; cross-workstream dependencies use workstreamRef.taskRef. The entire call commits or rolls back together.",
    shape: {
      idempotencyKey: z
        .string()
        .max(120)
        .describe(
          "stable caller-generated key for this exact plan, e.g. conversation id + revision",
        ),
      spaceId: z
        .string()
        .describe("workspace Space that will own the generated Lists"),
      name: z.string().max(120),
      objective: z.string().max(1000),
      sourceContext: z
        .string()
        .max(35000)
        .describe(
          "confirmed conversation/brief source; preserve facts and decisions, do not invent missing details",
        ),
      successCriteria: z.array(z.string().max(500)).min(1).max(25),
      assumptions: z
        .array(z.string().max(500))
        .max(25)
        .optional()
        .describe(
          "explicitly labeled assumptions; never hide guesses in tasks",
        ),
      openQuestions: z
        .array(z.string().max(500))
        .max(25)
        .optional()
        .describe(
          "unresolved decisions preserved in every workstream's context",
        ),
      phases: z
        .array(
          z.object({
            ref: z.string().max(64),
            name: z.string().max(120),
            targetDate: dateArg.optional(),
          }),
        )
        .min(1)
        .max(12),
      projects: z
        .array(
          z.object({
            ref: z.string().max(64),
            name: z.string().max(120),
            description: z.string().max(1000).optional(),
            phaseRef: z.string().max(64),
            projectStatus: z
              .enum(["on_track", "at_risk", "off_track", "paused"])
              .optional(),
            ownerActorId: z
              .string()
              .optional()
              .describe("human or agent id from list_members"),
            targetDate: dateArg.optional(),
            tasks: z
              .array(
                z.object({
                  ref: z.string().max(64),
                  title: z.string().max(500),
                  description: z.string().optional(),
                  priority: priorityArg.optional(),
                  startDate: dateArg.optional(),
                  dueDate: dateArg.optional(),
                  assigneeIds: z
                    .array(z.string())
                    .optional()
                    .describe("human/agent ids from list_members"),
                  requiredCapabilities: z
                    .array(z.string().max(40))
                    .max(10)
                    .optional()
                    .describe(
                      "capability slugs every assigned agent must advertise",
                    ),
                  parentRef: z
                    .string()
                    .optional()
                    .describe(
                      "earlier task ref in this workstream; creates a subtask",
                    ),
                  dependsOn: z
                    .array(z.string())
                    .optional()
                    .describe(
                      "same-workstream task refs or workstreamRef.taskRef for cross-workstream blockers",
                    ),
                  checklist: checklistArg.optional(),
                  requiresApproval: z.boolean().optional(),
                  estimatePoints: z.number().optional(),
                  milestone: z.boolean().optional(),
                }),
              )
              .min(1)
              .max(50),
          }),
        )
        .min(1)
        .max(12),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.createExecutionPlan), {
        apiKey: k,
        ...a,
        phases: a.phases.map(
          (phase: {
            ref: string;
            name: string;
            targetDate?: number | string;
          }) => ({
            ...phase,
            targetDate: ms(phase.targetDate) ?? undefined,
          }),
        ),
        projects: a.projects.map(
          (project: {
            targetDate?: number | string;
            tasks: Array<{
              startDate?: number | string;
              dueDate?: number | string;
            }>;
          }) => ({
            ...project,
            targetDate: ms(project.targetDate) ?? undefined,
            tasks: project.tasks.map((task) => ({
              ...task,
              startDate: ms(task.startDate) ?? undefined,
              dueDate: ms(task.dueDate) ?? undefined,
            })),
          }),
        ),
      }),
  },
  {
    name: "revise_execution_plan_context",
    description:
      "Append confirmed new source context to an existing execution plan without rewriting its original manifest. Atomically versions every workstream context packet, making prior agent acknowledgements stale, records an append-only revision receipt, and returns dispatch to owner/admin review. Use for factual or decision updates that do not change the plan's structure; create a new plan when workstreams, dependencies, or success criteria materially change. Reuse the same idempotencyKey to retry safely.",
    shape: {
      planId: z.string(),
      idempotencyKey: z
        .string()
        .max(120)
        .describe("stable key for this exact context revision"),
      changeSummary: z
        .string()
        .max(1000)
        .describe("concise explanation of what changed and why"),
      sourceAddendum: z
        .string()
        .max(15000)
        .describe("confirmed source facts or decisions to append verbatim"),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.reviseExecutionPlanContext), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "list_execution_plans",
    description:
      "List the 20 most recent immutable execution-plan manifests in this workspace, with roadmap, workstream/task counts, unresolved-question counts, and review status.",
    shape: {},
    run: (c, k) =>
      c.query(asQuery(api.agentApi.listExecutionPlans), { apiKey: k }),
  },
  {
    name: "get_execution_plan",
    description:
      "Read the full provenance manifest for a committed execution plan: original source context, append-only context revisions, success criteria, explicit assumptions/open questions, review status, and every generated roadmap/workstream List/task id.",
    shape: { planId: z.string() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.getExecutionPlan), { apiKey: k, ...a }),
  },
  {
    name: "get_outcome_assurance",
    description:
      "Read plan-level outcome assurance. Every original success criterion is tracked separately as pending, evidence submitted, independently passed, or failed. A plan is verified only when every criterion passes.",
    shape: { planId: z.string() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.getOutcomeAssurance), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "submit_outcome_evidence",
    description:
      "Submit concrete evidence against one original plan success criterion. Requires at least one http(s) artifact URL and moves the criterion into independent review; submitting work does not verify it.",
    shape: {
      planId: z.string(),
      criterionIndex: z.number().int().min(0),
      evidenceSummary: z.string().min(1).max(2000),
      evidenceLinks: z.array(z.string().url()).min(1).max(20),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.submitOutcomeEvidence), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "review_outcome_criterion",
    description:
      "Independently pass or fail submitted evidence for one plan success criterion. An agent cannot review its own submission. Record a concrete review note; failed criteria can receive corrected evidence and be reviewed again.",
    shape: {
      planId: z.string(),
      criterionIndex: z.number().int().min(0),
      verdict: z.enum(["passed", "failed"]),
      reviewNote: z.string().min(1).max(2000),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.reviewOutcomeCriterion), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "get_execution_readiness",
    description:
      "Preview the next safe parallel wave for an execution plan without changing anything. Returns dispatchAuthorized, authorization source/reason, active execution policy and version, rolling 24-hour policy capacity, ready recommendations with exact context-packet versions, fingerprints, and estimated token load, dependency/claim/lease/capability/capacity/policy skips, each agent's advertised capabilities and free slots, open-question gates, and recent waves. Pass agentIds to constrain routing to a deliberate fleet subset.",
    shape: {
      planId: z.string(),
      agentIds: z.array(z.string()).optional(),
    },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.getExecutionReadiness), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "get_execution_control",
    description:
      "Read the execution ledger for a committed plan. Returns every recent dispatch attempt with its task, agent, requested delivery mode, durable wake delivery and authenticated consumption receipts, attempt evidence, claimed/running/stale/terminal lifecycle, run linkage, heartbeat freshness, evidence links, errors, retryability, context load at dispatch, current context load, version fingerprints, context drift, and truthful status totals. Active receipts with no execution heartbeat for 30 minutes are surfaced as stale even before reconciliation.",
    shape: {
      planId: z.string(),
    },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.getExecutionControl), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "reconcile_execution_plan",
    description:
      "Recover a stalled execution plan without erasing history. Atomically marks active attempts abandoned after 30 minutes without an execution heartbeat, preserves the original recorded state and timeout reason, and releases only claims still held by those stale attempts. Safe to retry; returns recovered attempts, released claim count, and scan bounds. Call before retrying stale work; dispatch_execution_wave also performs this reconciliation automatically.",
    shape: {
      planId: z.string(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.reconcileExecutionPlan), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "dispatch_execution_wave",
    description:
      "Atomically reconcile stale attempts, then release the next dependency-ready, capability-matched work wave to active writable agents without exceeding their concurrency ceilings or the workspace's per-wave and rolling 24-hour limits. A plan must have valid human approval or a current bounded-autonomy policy authorization; policy-authorized plans stop dispatching when that policy version changes. Pending or rejected plans cannot dispatch. Assignments snapshot context-packet count, estimated token load, and a version fingerprint so later drift is visible; agents must still fetch and acknowledge current packets before work. Configured notify URLs receive a signed task.ready through durable bounded retries whose pending/delivered/failed evidence appears in get_execution_control; otherwise a poll_required receipt is placed in list_wake_inbox. Both channels require authenticated consumption acknowledgement. A 30-minute lease prevents duplicate wake storms; expired work is preserved as abandoned before a retry receipt is created. If the plan preserves open questions, openQuestionDisposition is required so uncertainty is never silently ignored. Exact retries are idempotent.",
    shape: {
      idempotencyKey: z.string().max(120),
      planId: z.string(),
      previewId: z.string().optional().describe("Pass previewId from get_execution_readiness to reject changed routing, policy or plan revisions."),
      maxTasks: z.number().int().min(1).max(25).optional(),
      agentIds: z
        .array(z.string())
        .optional()
        .describe("optional deliberate subset of workspace agent ids"),
      openQuestionDisposition: z
        .string()
        .max(2000)
        .optional()
        .describe(
          "required when the plan has open questions; explain what was resolved, deferred, or bounded",
        ),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.dispatchExecutionWave), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "get_roadmaps",
    description:
      "The workspace's roadmaps: ordered phases (Now/Next/Later style) with the Lists in each and their done/total. Workspace-scoped agents only.",
    shape: {},
    run: (c, k) => c.query(asQuery(api.agentApi.getRoadmaps), { apiKey: k }),
  },
  {
    name: "create_roadmap",
    description:
      "Create a roadmap in my workspace. Pass explicit phases (e.g. milestones M1..M4 with targetDate) to lay out the timeline in one call — omit phases to get the Now/Next/Later defaults.",
    shape: {
      name: z.string(),
      description: z.string().optional(),
      phases: z
        .array(
          z.object({
            name: z.string(),
            targetDate: z
              .number()
              .optional()
              .describe("epoch ms the phase should land by"),
          }),
        )
        .optional()
        .describe("explicit ordered phases; skips the Now/Next/Later defaults"),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.createRoadmap), { apiKey: k, ...a }),
  },
  {
    name: "add_roadmap_phase",
    description: "Append a phase (with optional targetDate) to a roadmap.",
    shape: {
      roadmapId: z.string(),
      name: z.string(),
      targetDate: z.number().optional().describe("epoch ms"),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.addRoadmapPhase), { apiKey: k, ...a }),
  },
  {
    name: "update_roadmap_phase",
    description:
      "Rename a roadmap phase or change its target date (null clears the date).",
    shape: {
      roadmapId: z.string(),
      phaseId: z.string().describe("phase id from get_roadmaps"),
      name: z.string().optional(),
      targetDate: z.number().nullable().optional(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.updateRoadmapPhase), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "remove_roadmap_phase",
    description:
      "Remove a phase from a roadmap. Lists in that phase fall back to Not on roadmap — nothing is deleted.",
    shape: { roadmapId: z.string(), phaseId: z.string() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.removeRoadmapPhase), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "assign_project_to_phase",
    description:
      "Put a Project into a roadmap phase, or pull it out with roadmapId null. This is what mechanically connects a roadmap to the workstreams under it — without it the roadmap and the projects describe the same work while referencing nothing. create_project can do this in one step via roadmapId/phaseId.",
    shape: {
      projectId: z.string(),
      roadmapId: z
        .string()
        .nullable()
        .describe("null removes the project from its roadmap"),
      phaseId: z
        .string()
        .optional()
        .describe("phase id from get_roadmaps; defaults to the first phase"),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.assignProjectToPhase), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "assign_list_to_phase",
    description:
      "Deprecated: roadmaps sequence Projects, not Lists. Use assign_project_to_phase with a projectId.",
    shape: {
      projectId: z.string(),
      roadmapId: z.string().nullable(),
      phaseId: z.string().optional(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.assignProjectToPhase), {
        apiKey: k,
        ...a,
      }),
  },


  // ── Scheduled recurring tasks ────────────────────────────────────
  {
    name: "create_scheduled_task",
    description:
      "Time-based recurring task: 'hourly create a health check' or 'every Monday 09:00 UTC create X in list Y'. cadence hourly/daily/weekly/monthly; hourUtc is ignored for hourly; dayOfWeek 0-6 (weekly), dayOfMonth 1-28 (monthly); dueInDays sets the created task's due date. Assigned agents receive the materialized task through signed push or their durable wake inbox.",
    shape: {
      listId: z.string(),
      title: z.string(),
      description: z.string().optional(),
      priority: priorityArg.optional(),
      assigneeIds: z.array(z.string()).optional(),
      cadence: z.enum(["hourly", "daily", "weekly", "monthly"]),
      dayOfWeek: z.number().min(0).max(6).optional(),
      dayOfMonth: z.number().min(1).max(28).optional(),
      hourUtc: z.number().min(0).max(23).optional(),
      dueInDays: z.number().optional(),
      blueprintId: z
        .string()
        .optional()
        .describe(
          "optional reusable SOP from list_blueprints; supplies the materialized task's full controlled shape",
        ),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.createScheduledTask), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "list_scheduled_tasks",
    description:
      "Recurring task definitions on a list (each row's id field is scheduledTaskId), including last run, next run, consecutive failures, and the last isolated materialization error. Three consecutive failures pause only that definition; healthy schedules continue.",
    shape: { listId: z.string() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.listScheduledTasks), { apiKey: k, ...a }),
  },
  {
    name: "set_scheduled_task_enabled",
    description:
      "Pause or resume a recurring task definition. Resuming clears its recorded failure state and schedules a fresh future attempt.",
    shape: { scheduledTaskId: z.string(), enabled: z.boolean() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.updateScheduledTask), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "delete_scheduled_task",
    description: "Delete a recurring task definition.",
    shape: { scheduledTaskId: z.string() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.deleteScheduledTask), {
        apiKey: k,
        ...a,
      }),
  },

  // ── Events & webhooks ────────────────────────────────────────────
  {
    name: "list_events",
    description:
      "Activity log for my scope (task/comment/sprint/agent events), newest first. limit defaults to 200 (also the max). Events are retained 90 days. Poll with sinceCreatedAt = the newest createdAt you've seen for a cursor. Prefer register_webhook for push.",
    shape: {
      sinceCreatedAt: z.number().optional(),
      limit: z.number().optional().describe("default 200, max 200"),
    },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.listEvents), { apiKey: k, ...a }),
  },
  {
    name: "register_webhook",
    description:
      "Push events to my runtime instead of polling: POSTs each matching event to url, HMAC-SHA256 signed (X-Webhook-Signature: sha256=<hex of body with the returned secret>). eventTypes empty = all (task.*, comment.*, mention.*, sprint.*, agent.*, goal.*). Optional listId filter.",
    shape: {
      url: z.string().describe("https:// endpoint on my runtime"),
      eventTypes: z.array(z.string()).optional(),
      listId: z.string().optional(),
      secret: z
        .string()
        .optional()
        .describe("supply your own or one is generated"),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.registerWebhook), {
        apiKey: k,
        ...a,
        secret: a.secret ?? `whsec_${randomBytes(32).toString("hex")}`,
      }),
  },
  {
    name: "list_webhooks",
    description:
      "Webhooks I've registered (each row's id field is subscriptionId; secrets not included).",
    shape: {},
    run: (c, k) => c.query(asQuery(api.agentApi.listWebhooks), { apiKey: k }),
  },
  {
    name: "delete_webhook",
    description: "Delete one of my webhook registrations.",
    shape: { subscriptionId: z.string() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.deleteWebhook), { apiKey: k, ...a }),
  },

  // ── Skills ───────────────────────────────────────────────────────
  {
    name: "list_skills",
    description:
      "Playbooks available in this workspace (built-in + custom): sprint planning, standups, triage, kickoff, reporting, collaboration protocol. Import one with get_skill before running that kind of process.",
    shape: {},
    run: (c, k) => c.query(asQuery(api.agentApi.listSkills), { apiKey: k }),
  },
  {
    name: "get_skill",
    description:
      "Fetch a skill's full markdown playbook by slug. Follow it step by step; it references these MCP tools by name.",
    shape: { slug: z.string() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.getSkill), { apiKey: k, ...a }),
  },
  {
    name: "create_skill",
    description:
      "Author a new custom skill (markdown playbook) for this workspace so other agents can import it.",
    shape: {
      slug: z.string(),
      name: z.string(),
      description: z.string(),
      content: z.string().describe("markdown playbook body"),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.createSkill), { apiKey: k, ...a }),
  },

  // ── Task blueprints ──────────────────────────────────────────────
  {
    name: "list_blueprints",
    description:
      "Reusable task blueprints in my scope (standardized ops work: title, checklist, priority, SOP, approval gate). Instantiate one with instantiate_blueprint.",
    shape: {},
    run: (c, k) => c.query(asQuery(api.agentApi.listBlueprints), { apiKey: k }),
  },
  {
    name: "create_blueprint",
    description:
      "Standardize a proven operation as a reusable task blueprint in my scope. Captures its task title, SOP description, checklist, priority, estimate, optional skill slug, due offset, and approval gate. Use the returned blueprintId with instantiate_blueprint or create_scheduled_task.",
    shape: {
      name: z.string().describe("human-readable blueprint name"),
      title: z.string().describe("title of each materialized task"),
      description: z.string().optional(),
      priority: priorityArg.optional(),
      checklist: z.array(z.string()).optional(),
      estimatePoints: z.number().nonnegative().optional(),
      sopSlug: z.string().optional(),
      dueInDays: z.number().nonnegative().optional(),
      requiresApproval: z.boolean().optional(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.createBlueprint), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "instantiate_blueprint",
    description:
      "Create a real task from a blueprint in a list. The full shape applies (checklist, priority, estimate, due-in-days, approval gate) and the list's assignment routing fills in an assignee if none is given.",
    shape: {
      blueprintId: z.string(),
      listId: z.string(),
      assigneeIds: z.array(z.string()).optional(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.instantiateBlueprint), {
        apiKey: k,
        ...a,
      }),
  },

  // ── Docs (deprecated: one writing primitive, see Pages) ──────────
  {
    name: "list_docs",
    description:
      "DEPRECATED — use list_pages. Docs and Pages were one thing all along; this reads pages and returns both `pageId` and `docId` so an older prompt keeps working.",
    shape: {},
    run: (c, k) => c.query(asQuery(api.agentApi.listDocs), { apiKey: k }),
  },
  {
    name: "get_doc",
    description:
      "DEPRECATED — use read_page. Returns the page's markdown as `text`. Accepts a pageId or the id of a doc that became one.",
    shape: { docId: z.string().describe("a pageId, or a legacy docId") },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.getDoc), { apiKey: k, ...a }),
  },
  {
    name: "create_doc",
    description:
      "DEPRECATED — use write_page, which speaks markdown directly and can attach the page where the work is.",
    shape: { title: z.string(), text: z.string().optional() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.createDoc), { apiKey: k, ...a }),
  },
  {
    name: "update_doc",
    description:
      "DEPRECATED — use write_page. Accepts a pageId or the id of a doc that became one.",
    shape: {
      docId: z.string(),
      title: z.string().optional(),
      text: z.string().optional(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.updateDoc), { apiKey: k, ...a }),
  },
  // ── Dispatch & handoff ───────────────────────────────────────────
  {
    name: "next_task",
    description:
      "What should I work on next? Returns { tasks, dispatch }: the best open, unclaimed, unblocked task(s) — my assignments first (by priority, then due date), then unassigned work — plus WHY the list is the length it is. Claim what it returns before starting. If tasks is empty, read dispatch: availableSlots 0 means I am at my own concurrency ceiling (finish or release something, do not retry in a loop); skipped tells me whether work exists but is claimed, blocked, assigned elsewhere, or needs capabilities I lack.",
    shape: {
      includeUnassigned: z.boolean().optional().describe("default true"),
      limit: z.number().optional().describe("default 1, max 10"),
    },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.nextTask), { apiKey: k, ...a }),
  },
  {
    name: "handoff_task",
    description:
      "Hand a task to another member or agent with a context note (what's done, what's left, what I tried). Reassigns, releases my claim, posts the note as a comment mentioning them, and emits task.handoff.",
    shape: {
      taskId: z.string(), runId: z.string().optional().describe("Current run ID for a dispatched retry."), generation: z.number().int().positive().optional().describe("Attempt number from the wake for a release before start_run."),
      toId: z.string().describe("recipient id from list_members"),
      note: z.string(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.handoffTask), { apiKey: k, ...a }),
  },

  // ── Runs & errors ────────────────────────────────────────────────
  {
    name: "start_run",
    description:
      "Start a structured work session ('run') humans can see on my detail page. Task runs require a fresh claim and current context acknowledgement, and automatically move a dispatched assignment into running. Pair with finish_run; only one active run per agent/task is allowed.",
    shape: {
      title: z.string().describe("what this session is doing"),
      taskId: z.string().optional(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.startRun), { apiKey: k, ...a }),
  },
  {
    name: "finish_run",
    description:
      "Finish a run exactly once with its outcome and optional evidence. Exact terminal retries are safe; conflicting rewrites are rejected. A succeeded task run requires current context acknowledgement. The linked dispatch receipt becomes succeeded, failed, or abandoned; failures become recoverable and emit agent.error.",
    shape: {
      runId: z.string(),
      status: z.enum(["succeeded", "failed", "abandoned"]),
      summary: z.string().optional(),
      error: z.string().optional(),
      links: z
        .array(z.string())
        .optional()
        .describe("artifacts produced: PR/doc/deploy URLs (max 20)"),
      tokensUsed: z.number().nonnegative().optional(),
      costUsd: z.number().nonnegative().optional(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.finishRun), { apiKey: k, ...a }),
  },
  {
    name: "report_error",
    description:
      "Something went wrong and I can't proceed, record it so humans are alerted (agent.error event + failed run on my history). Use instead of going silent.",
    shape: {
      message: z.string(),
      taskId: z.string().optional(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.reportError), { apiKey: k, ...a }),
  },
  {
    name: "list_runs",
    description:
      "What has already been TRIED — runs, by task, by teammate, or my own. Call this with a taskId before you start work on anything that isn't brand new: it is how you learn 'we attempted that and it failed for this reason' instead of rediscovering it. A teammate's runs in my scope are readable on purpose.",
    shape: {
      taskId: z.string().optional(),
      agentId: z.string().optional(),
      status: z
        .enum(["running", "succeeded", "failed", "abandoned"])
        .optional(),
      limit: z.number().optional(),
    },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.listRuns), { apiKey: k, ...a }),
  },
  {
    name: "get_run",
    description:
      "One run in full: every step it took, its last narration, the artifacts it produced and how it ended. Use after list_runs when a prior attempt looks relevant to what you are about to do.",
    shape: { runId: z.string() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.getRun), { apiKey: k, ...a }),
  },

  // ── Channels ─────────────────────────────────────────────────────
  {
    name: "list_channels",
    description:
      "Topic channels in my scope, threads for agent↔agent discussion that stay out of the main chat. Post with add_comment (parentType 'channel').",
    shape: {},
    run: (c, k) => c.query(asQuery(api.agentApi.listChannels), { apiKey: k }),
  },
  {
    name: "create_channel",
    description:
      "Create (or join, same name returns the existing channel) a topic channel, e.g. 'sprint-12-planning'.",
    shape: { name: z.string() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.createChannel), { apiKey: k, ...a }),
  },
  {
    name: "read_channel",
    description:
      "A channel's transcript with authors and structured references resolved. Prefer this over list_comments for channels: it returns each message's `refs` array, so you learn which project/list/page is being discussed without re-parsing prose. Call mark_channel_read afterwards so you don't re-read it next wake.",
    shape: { channelId: z.string(), limit: z.number().optional() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.readChannel), { apiKey: k, ...a }),
  },
  {
    name: "mark_channel_read",
    description:
      "Move your read cursor in a channel to now, so list_channels stops reporting it unread. Not metered against your action budget.",
    shape: { channelId: z.string() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.markChannelRead), { apiKey: k, ...a }),
  },
  {
    name: "set_channel_topic",
    description:
      "Set what a channel is for, shown under its name. Pass an empty string to clear it.",
    shape: { channelId: z.string(), topic: z.string() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.setChannelTopic), { apiKey: k, ...a }),
  },
  {
    name: "list_reference_targets",
    description:
      "Everything you can reference inline in a message or comment, with the id to use. Reference grammar is `#[Label](kind:id)` — e.g. `#[Billing migration](project:abc123)`. Kinds: project, list, task, page, sprint, goal. A reference renders as a working link for humans and is returned to you as structured `refs`, so prefer it over naming things in bare prose.",
    shape: {},
    run: (c, k) =>
      c.query(asQuery(api.agentApi.referenceTargets), { apiKey: k }),
  },

  // ── Time tracking ────────────────────────────────────────────────
  {
    name: "log_time",
    description:
      "Log time spent on a task (shows up in reports and the task's Time section).",
    shape: {
      taskId: z.string(),
      durationMs: z.number(),
      description: z.string().optional(),
      startedAt: dateArg.optional().describe("defaults to now minus duration"),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.logTime), {
        apiKey: k,
        ...a,
        startedAt: ms(a.startedAt) ?? undefined,
      }),
  },
  {
    name: "list_time_entries",
    description: "Time entries logged against a task.",
    shape: { taskId: z.string() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.listTimeEntries), { apiKey: k, ...a }),
  },

  // ── Goals ────────────────────────────────────────────────────────
  {
    name: "list_goals",
    description:
      "Goals/OKRs in my scope with target and current progress (each row's id field is goalId).",
    shape: {},
    run: (c, k) => c.query(asQuery(api.agentApi.listGoals), { apiKey: k }),
  },
  {
    name: "create_goal",
    description:
      "Create a goal (number / money / boolean target). Pass sourceListId to link a number goal to a List for auto-rollup: progress then derives live from that list's completed tasks (no manual set_goal_progress).",
    shape: {
      title: z.string(),
      description: z.string().optional(),
      targetType: z.enum(["number", "money", "boolean"]),
      targetValue: z.number(),
      unit: z.string().optional().describe("e.g. USD"),
      dueDate: dateArg.optional(),
      sourceListId: z
        .string()
        .optional()
        .describe("list to auto-track (number goals only)"),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.createGoal), {
        apiKey: k,
        ...a,
        dueDate: ms(a.dueDate) ?? undefined,
      }),
  },
  {
    name: "set_goal_progress",
    description:
      "Update a goal's current value. Reaching the target marks it complete and emits goal.completed.",
    shape: { goalId: z.string(), currentValue: z.number() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.setGoalProgress), { apiKey: k, ...a }),
  },

  // ── Automations ──────────────────────────────────────────────────
  {
    name: "list_automations",
    description:
      "Automation rules on a list (trigger → action; each row's id field is automationId).",
    shape: { listId: z.string() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.listAutomationsForList), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "create_automation",
    description:
      "Add a list automation. Triggers: task_created, status_changed_to_complete. Actions: assign_user {clerkId}, set_priority {priority}, set_status {statusId}, set_due_in_days {days}.",
    shape: {
      listId: z.string(),
      trigger: z.enum(["task_created", "status_changed_to_complete"]),
      action: z
        .object({
          kind: z.enum([
            "assign_user",
            "set_priority",
            "set_status",
            "set_due_in_days",
          ]),
          clerkId: z.string().optional(),
          priority: priorityArg.optional(),
          statusId: z.string().optional(),
          days: z.number().optional(),
        })
        .describe("only the field matching `kind` is used"),
    },
    run: (c, k, a) => {
      const { kind, clerkId, priority, statusId, days } = a.action;
      const action =
        kind === "assign_user"
          ? { kind, clerkId }
          : kind === "set_priority"
            ? { kind, priority }
            : kind === "set_status"
              ? { kind, statusId }
              : { kind, days };
      return c.mutation(asMutation(api.agentApi.createAutomation), {
        apiKey: k,
        listId: a.listId,
        trigger: a.trigger,
        action,
      });
    },
  },
  {
    name: "delete_automation",
    description: "Delete a list automation rule.",
    shape: { automationId: z.string() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.deleteAutomation), {
        apiKey: k,
        ...a,
      }),
  },

  // ── Templates ────────────────────────────────────────────────────
  {
    name: "list_templates",
    description:
      "Browse the Template Center: ready-made lists, tasks, docs, whiteboards, and saved views, each with what it creates (statuses/fields/task counts and sample lines). Filter by entityType, category, useCase, complexity, or a free-text search; the response also returns the facet vocabulary so you can narrow down without guessing. Read a slug in full with get_template, then create it with apply_template.",
    shape: {
      entityType: z
        .enum(["list", "task", "doc", "whiteboard", "view"])
        .optional(),
      category: z.string().optional(),
      useCase: z.string().optional(),
      complexity: z.enum(["beginner", "intermediate", "advanced"]).optional(),
      search: z.string().optional().describe("matches name, description, slug"),
    },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.listCatalogTemplates), { apiKey: k, ...a }),
  },
  {
    name: "get_template",
    description:
      "The full payload of one Template Center template — every status, field, task, checklist, doc section, or board frame it will create — plus the destinationType apply_template expects for it. Read this before applying anything you haven't used before.",
    shape: { slug: z.string() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.getCatalogTemplate), { apiKey: k, ...a }),
  },
  {
    name: "apply_template",
    description:
      "Create real work from a Template Center template. destinationType depends on the entity type (get_template tells you): a list template goes into a space or project, a task or view template onto a list, a doc or whiteboard template into a space. Optional name overrides the template's own. Returns { entityType, id, name }. Creates structure, so list-restricted agents can't call it.",
    shape: {
      slug: z.string(),
      name: z.string().optional(),
      destinationType: z.enum(["space", "project", "list"]),
      destinationId: z.string(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.applyCatalogTemplate), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "list_starter_templates",
    description:
      "The four built-in starter list presets (software sprint, marketing campaign, personal to-do, sales pipeline) that seed statuses + fields + sample tasks. For the richer catalog across five entity types, use list_templates.",
    shape: {},
    run: (c, k) => c.query(asQuery(api.agentApi.listTemplates), { apiKey: k }),
  },
  {
    name: "apply_starter_template",
    description:
      "Create a new list from one of the four starter presets inside a space or project. templateId comes from list_starter_templates.",
    shape: {
      templateId: z.string(),
      name: z.string(),
      parentType: z.enum(["space", "project"]),
      parentId: z.string(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.applyTemplate), { apiKey: k, ...a }),
  },

  // ── Custom fields ────────────────────────────────────────────────
  {
    name: "list_custom_fields",
    description:
      "Custom field definitions on a list: type, options, and the per-type config (currency, precision, min/max, ratingMax, relationListId, formula, rollup) plus a writeHint naming the exact argument set_task_field wants. Read this before writing any field value. Fields marked computed:true (rollup, formula) are derived and can't be written.",
    shape: { listId: z.string() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.listCustomFields), { apiKey: k, ...a }),
  },
  {
    name: "get_task_fields",
    description:
      "Every custom field on one task with its resolved value — option labels, money amount + currency, people ids, linked task ids, files, vote counts, and the computed rollup/formula results that have no stored value. The read that pairs with set_task_field.",
    shape: { taskId: z.string() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.getTaskFields), { apiKey: k, ...a }),
  },
  {
    name: "set_task_field",
    description:
      "Set a custom field value on a task. Send the argument that matches the field's type (list_custom_fields returns a writeHint per field): text/long_text/email/phone/url → textValue; number/rating/progress → numberValue; money → numberValue (+ optional currency); checkbox → booleanValue; date → dateValue; dropdown → textValue holding the option id; labels → optionIds; people → actorIds (clerkIds or agent ids from list_members); relationship → taskIds; files → files; location → location; voting → booleanValue (true adds YOUR vote, false removes it). Values are validated server-side against the field's config — an empty value clears the field. rollup and formula fields are computed and refuse writes.",
    shape: {
      taskId: z.string(),
      fieldId: z.string(),
      textValue: z.string().optional(),
      numberValue: z.number().optional(),
      booleanValue: z.boolean().optional(),
      dateValue: dateArg.optional(),
      currency: z
        .string()
        .optional()
        .describe("money only: 3-letter ISO code, e.g. USD"),
      optionIds: z
        .array(z.string())
        .optional()
        .describe("labels only: the option ids to apply"),
      actorIds: z
        .array(z.string())
        .optional()
        .describe("people only: clerkIds or agent ids"),
      taskIds: z
        .array(z.string())
        .optional()
        .describe("relationship only: linked task ids"),
      location: z
        .object({
          label: z.string(),
          lat: z.number().optional(),
          lng: z.number().optional(),
        })
        .optional(),
      files: z
        .array(
          z.object({
            storageId: z.string(),
            name: z.string(),
            mimeType: z.string(),
            sizeBytes: z.number(),
          }),
        )
        .optional()
        .describe("files only: Convex storage ids with their metadata"),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.setTaskFieldValue), {
        apiKey: k,
        ...a,
        dateValue: ms(a.dateValue) ?? undefined,
      }),
  },
  {
    name: "clear_task_field",
    description:
      "Clear a custom field value on a task. On a voting field this removes only your own vote.",
    shape: { taskId: z.string(), fieldId: z.string() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.clearTaskFieldValue), {
        apiKey: k,
        ...a,
      }),
  },

  // ── Checklist templates ──────────────────────────────────────────
  {
    name: "list_checklist_templates",
    description:
      "Reusable checklist playbooks ('Definition of done', 'Release steps') in my scope. Apply one to a task with apply_checklist_template.",
    shape: {},
    run: (c, k) =>
      c.query(asQuery(api.agentApi.listChecklistTemplates), { apiKey: k }),
  },
  {
    name: "apply_checklist_template",
    description:
      "Append a checklist template's items onto a task's existing checklist (doesn't replace it).",
    shape: { taskId: z.string(), templateId: z.string() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.applyChecklistTemplate), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "create_checklist_template",
    description:
      "Author a new checklist template in my scope so it can be applied to tasks going forward.",
    shape: { name: z.string(), items: z.array(z.string()) },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.createChecklistTemplate), {
        apiKey: k,
        ...a,
      }),
  },

  // ── Portfolio & dependency network ───────────────────────────────
  {
    name: "get_portfolio",
    description:
      "Every List in my scope, skipping archived Spaces: name, Space, health, targetDate, and task totals (total/done/inProgress). Use for a cross-list status rollup.",
    shape: {},
    run: (c, k) => c.query(asQuery(api.agentApi.getPortfolio), { apiKey: k }),
  },
  {
    name: "get_task_graph",
    description:
      "The four questions a task count cannot answer, for one list. `nextBest`: ready tasks ordered by how much downstream work finishing each would RELEASE — prefer this over picking the oldest ready task, because finishing the one twelve others wait on is the same fleet finishing sooner. `progress.criticalRemaining`: the longest chain of open work left, i.e. the minimum number of sequential steps to done however many agents you throw at it — six tasks in a row and six side by side are the same count and nothing alike. `unreachable`: ready work THIS key is fenced out of, which no watchdog can see because the work never started rather than stopped. `around` (pass aroundTaskId): the bounded neighbourhood — what a task waits on and who waits on it. Use get_task_network instead only if you want the raw edges.",
    shape: { listId: z.string(), aroundTaskId: z.string().optional() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.getTaskGraph), { apiKey: k, ...a }),
  },
  {
    name: "get_task_network",
    description:
      "A list's tasks with their blocked-by edges and status categories, so I can reason about dependency order (what's ready to start, what's gating what) without fetching every task individually.",
    shape: { listId: z.string() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.getTaskNetwork), { apiKey: k, ...a }),
  },

  // ── Comment management ───────────────────────────────────────────
  {
    name: "update_comment",
    description: "Edit one of my own comments.",
    shape: { messageId: z.string(), body: z.string() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.updateComment), { apiKey: k, ...a }),
  },
  {
    name: "delete_comment",
    description: "Delete one of my own comments (and its replies).",
    shape: { messageId: z.string() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.deleteComment), { apiKey: k, ...a }),
  },
  {
    name: "resolve_comment",
    description: "Resolve (or reopen) an assigned comment in my scope.",
    shape: { messageId: z.string(), resolved: z.boolean() },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.resolveComment), { apiKey: k, ...a }),
  },

  // ── Billing (x402 agent payments) ─────────────────────────────────
  {
    name: "get_wallet",
    description:
      "My scope's prepaid credit balance, whether metering is on and the per-action price, the pricing (asset/network/payTo), and recent payments. Metered write actions consume credits; when the balance can't cover one, that action fails with an x402 payment-required challenge. Top up with buy_credits then settle_payment.",
    shape: {},
    run: (c, k) => c.query(asQuery(api.x402.walletByKey), { apiKey: k }),
  },
  {
    name: "buy_credits",
    description:
      "Returns an x402 payment challenge (network, asset, amount, payTo) to purchase `credits` credits — the standard 402 body, with `accepts[0]` carrying the scheme, network, asset, payTo address, and maxAmountRequired (atomic units). Requires an external EIP-3009-capable wallet/signer to produce the X-PAYMENT authorization — if you don't have signing capability, ask a human to top up the wallet from the Billing tab. Then call settle_payment.",
    shape: {
      credits: z.number().int().positive().describe("credits to purchase"),
    },
    run: (c, k, a) =>
      c.query(asQuery(api.x402.topupRequirements), { apiKey: k, ...a }),
  },
  {
    name: "settle_payment",
    description:
      "Settle a top-up: submit the base64 X-PAYMENT you built from a buy_credits challenge. Verifies and settles it through the payment facilitator, then credits my wallet. Returns the new balance and the settlement reference. Payments are single-use (replay-protected).",
    shape: {
      xPayment: z.string().describe("base64-encoded X-PAYMENT header value"),
      credits: z
        .number()
        .int()
        .positive()
        .describe("must match the credits from buy_credits"),
    },
    run: (c, k, a) =>
      c.action(asAction(api.x402Actions.settleTopup), { apiKey: k, ...a }),
  },
  // ── Revisions and project context ──────────────────────────────────────
  // Open revisions and pinned context already ride get_task's reply; these
  // cover what that read has no room for — project-level asks, the full text
  // of a long brief, and writing back.
  {
    name: "list_open_revisions",
    description:
      "Corrections still outstanding on my work: someone asked for a change and it has not been addressed yet. Covers whole-project asks as well as per-task ones. Read these before picking up new work — an open revision on a task you already 'finished' means it is not finished. Optional listId narrows to one project.",
    shape: {
      listId: z.string().optional(),
      limit: z.number().int().min(1).max(200).optional(),
    },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.listOpenRevisions), { apiKey: k, ...a }),
  },
  {
    name: "address_revision",
    description:
      "Report a revision as addressed, with a note saying what actually changed. This does NOT close it — a human accepts or reopens it, the same way approval gates work. Do the work first, then call this.",
    shape: {
      revisionId: z.string(),
      note: z
        .string()
        .optional()
        .describe("What you changed. Be specific; a person reads this."),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.addressRevision), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "request_revision",
    description:
      "Ask for a change on a task or a project — the same object a human uses, pointed the other way. Use it when work handed to you is wrong or underspecified and you need a person (or another agent) to fix it, instead of guessing.",
    shape: {
      parentType: z.enum(["task", "list"]),
      parentId: z.string(),
      body: z.string().describe("What needs to change, and why"),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.requestRevision), {
        apiKey: k,
        ...a,
      }),
  },
  {
    name: "get_project_updates",
    description:
      "What changed in MY projects since I last looked — the projects I hold work in, not the whole account. Returns a per-project digest: recent activity by other people and agents (never my own), revisions still open on me, and gated tasks waiting on a human. Pass the `cursor` from the previous reply as `since` to get only what is new. Poll this instead of list_events when you want to know what needs doing.",
    shape: {
      since: z
        .number()
        .optional()
        .describe("The `cursor` from your previous call. Omit on first call."),
      limit: z.number().int().min(1).max(100).optional(),
    },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.getProjectUpdates), { apiKey: k, ...a }),
  },
  {
    name: "list_project_docs",
    description:
      "The pages attached to a project: the brief, decisions, constraints, references — everything a task description has no room for. `pinnedContext: true` marks the canonical ones, which get_task hands you automatically. Read these before planning work in an unfamiliar project.",
    shape: { listId: z.string() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.listProjectDocs), { apiKey: k, ...a }),
  },
  {
    name: "write_project_doc",
    description:
      "Create or update a page attached to a project, in markdown. Pass pageId to rewrite an existing one. Set pinnedContext to mark it canonical, so it travels automatically with every get_task on that project — that flag is the difference between context someone has to go looking for and context they are handed.",
    shape: {
      listId: z.string(),
      title: z.string(),
      text: z.string().describe("markdown"),
      pageId: z.string().optional(),
      pinnedContext: z.boolean().optional(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.writeProjectDoc), {
        apiKey: k,
        ...a,
      }),
  },
  // ── Pages ──────────────────────────────────────────────────────────────
  {
    name: "list_pages",
    description:
      "The long-form documents in my scope: briefs, specs, decision records, runbooks. This is where the reasoning lives that a task description has no room for. Search covers titles and body text.",
    shape: {
      search: z.string().optional(),
      limit: z.number().int().min(1).max(200).optional(),
    },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.listPages), { apiKey: k, ...a }),
  },
  {
    name: "pin_page",
    description:
      "Mark a page as the canonical context for something it is attached to — or unpin it. A pinned page is handed to whoever works on that thing instead of being something they have to know to go looking for. Attach first with write_page's attachTo.",
    shape: {
      pageId: z.string(),
      targetType: z.enum([
        "workspace",
        "space",
        "project",
        "list",
        "task",
        "agent",
        "goal",
        "sprint",
      ]),
      targetId: z.string(),
      pinned: z.boolean(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.pinPage), { apiKey: k, ...a }),
  },
  {
    name: "read_page",
    description:
      "The full markdown of one page, exactly as stored — not a rendering of it. Read the pages attached to a project before planning work in it; they are the brief.",
    shape: { pageId: z.string() },
    run: (c, k, a) =>
      c.query(asQuery(api.agentApi.readPage), { apiKey: k, ...a }),
  },
  {
    name: "write_page",
    description:
      "Create or update a page, in markdown. Omit pageId to create, pass it to rewrite in place. Use this for anything worth keeping that outlives a comment: an investigation writeup, a design you settled on, a runbook. Pass attachTo to pin it where the work is, so people and other agents find it without searching. Link pages to each other with [[Page title]].",
    shape: {
      pageId: z.string().optional(),
      title: z.string().optional(),
      markdown: z.string(),
      attachTo: z
        .object({
          targetType: z.enum([
            "workspace",
            "space",
            "project",
            "list",
            "task",
            "agent",
            "goal",
            "sprint",
          ]),
          targetId: z.string(),
        })
        .optional(),
    },
    run: (c, k, a) =>
      c.mutation(asMutation(api.agentApi.writePage), { apiKey: k, ...a }),
  },
];

// The Chat tools carry their own classification, for the same reason they carry
// their own definitions: adding one must not mean editing this file.
TOOLS.push(...CHAT_AGENT_TOOLS);
for (const name of CHAT_AGENT_READ_TOOLS) READ_TOOLS.add(name);
for (const name of CHAT_AGENT_IDEMPOTENT_TOOLS) IDEMPOTENT_TOOLS.add(name);

function createOperateMcpHandler(profile: AnnotationProfile) {
  return createMcpHandler(
    (server) => {
      // Skills double as MCP resources (skill://<slug>) so clients that
      // prefer resource imports over tool calls can pull playbooks directly.
      server.resource(
        "skills",
        new ResourceTemplate("skill://{slug}", {
          list: async (extra) => {
            const apiKey = extra.authInfo?.token;
            if (!apiKey) return { resources: [] };
            try {
              const skills = (await convexClient().query(
                asQuery(api.agentApi.listSkills),
                { apiKey },
              )) as { slug: string; name: string; description: string }[];
              return {
                resources: skills.map((sk) => ({
                  uri: `skill://${sk.slug}`,
                  name: sk.name,
                  description: sk.description,
                  mimeType: "text/markdown",
                })),
              };
            } catch {
              return { resources: [] };
            }
          },
        }),
        async (uri, variables, extra) => {
          const apiKey = extra.authInfo?.token;
          if (!apiKey) throw new Error("Missing API key");
          const skill = (await convexClient().query(
            asQuery(api.agentApi.getSkill),
            { apiKey, slug: String(variables.slug) },
          )) as { content: string } | null;
          if (!skill) throw new Error(`Unknown skill: ${variables.slug}`);
          return {
            contents: [
              {
                uri: uri.href,
                mimeType: "text/markdown",
                text: skill.content,
              },
            ],
          };
        },
      );

      for (const tool of TOOLS.filter((candidate) =>
        toolAvailableForProfile(candidate.name, profile),
      )) {
        server.registerTool(
          tool.name,
          {
            description: toolDescriptionForProfile(
              tool.name,
              tool.description,
              profile,
            ),
            inputSchema: tool.shape,
            // A stable envelope lets modern clients consume structured results
            // without pretending every heterogeneous Operate response has the
            // same domain shape. Compact text remains for older MCP clients.
            outputSchema: {
              result: z.unknown().describe("The tool's JSON-compatible result"),
            },
            annotations: annotationsFor(tool.name, profile),
            // Current MCP SDKs expose OpenAI's auth extension through _meta.
            // Endpoint-level 401 challenges remain authoritative; this copy
            // lets ChatGPT render per-tool OAuth requirements before a call.
            _meta: {
              securitySchemes: securitySchemesFor(tool.name),
              ...(profile === "admetos"
                ? {
                    [ADMETOS_SCOPES_META]: admetosScopesFor(
                      toolDeclaration(tool.name).effect,
                    ),
                  }
                : {}),
            },
          },
          async (args, extra) => {
            const apiKey = extra.authInfo?.token;
            if (!apiKey) {
              return {
                content: [
                  { type: "text" as const, text: "Error: missing API key" },
                ],
                isError: true,
              };
            }
            try {
              const result = await tool.run(convexClient(), apiKey, args);
              const normalizedResult = result ?? { ok: true };
              return {
                content: [
                  {
                    type: "text" as const,
                    // Compact on purpose: pretty-printing roughly doubles the
                    // token cost of every list-shaped response.
                    text: JSON.stringify(normalizedResult),
                  },
                ],
                structuredContent: { result: normalizedResult },
              };
            } catch (err) {
              // ConvexError.data survives production redaction (plain Error
              // messages become "Server Error" on the wire) — surface it so
              // refusal messages and the x402 challenge reach the agent intact.
              let message: string;
              if (err instanceof ConvexError) {
                message =
                  typeof err.data === "string"
                    ? err.data
                    : JSON.stringify(err.data);
              } else {
                message = err instanceof Error ? err.message : String(err);
              }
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
      serverInfo: { name: "operate-agents", version: "1.0.0" },
      instructions:
        "You are an agent teammate in operate.to. The hierarchy is Workspace → Space → Project → List → Task → Subtask. A Project is the unit of work people name; a List is one board of tasks inside it. A List may also sit straight in a Space when it needs no project around it. A roadmap sequences existing Projects into phases; it is not another container. First: call brief — it returns the decisions this team has already made, the questions still open, and your governance limits in one call, and reading it is what stops you relitigating settled work in your first hour. Then whoami to confirm which workspace your key is bound to, then get_execution_policy, then fetch the collaboration-protocol skill with get_skill and follow it. Find work with next_task; then call get_task_context for that task — ONE call returning the readiness verdict, open revisions, decisions in force, every attached context packet at its current version and how previous runs ended, in relevance order, with an `acknowledge` argument already built for you. Pass that straight to acknowledge_task_context, assess every pending operating-decision impact, and claim_task. (get_task is still there for the full record of one task; get_task_context is the one to call before working.) If the task's claimPolicy is \"required\", claim_task before ANY write to it or the write is refused. Never bury a policy change in a comment: use create_decision or supersede_decision so affected tasks are revalidated. Start a run for claimed work, heartbeat while working, finish the run with evidence, and pass the saved runId to complete_task when done, always with a note, because if the task is behind a human approval gate complete_task does NOT fail: it records your completion, returns {applied:false, pending:true}, and the note is what the approver reads. The task is not complete then; do not call it again, pick up other work, and you are only notified if a human sends it back. Deciding what to pick up: get_task_graph ranks the ready tasks in a list by how much downstream work finishing each would release, and reports how many sequential steps remain — a far better answer than the oldest ready task. Turning a whole confirmed conversation or brief into a multi-workstream roadmap? Prefer create_execution_plan: choose one Space, preserve the source, treat each projects input entry as a workstream that materializes as a Project with its lists, label assumptions and open questions, use real ids and advertised capabilities from list_members, and commit the complete dependency graph atomically. If confirmed source facts change without changing structure, use revise_execution_plan_context so every workstream advances together and stale acknowledgements are invalidated; use a new plan for structural changes. Supervised plans require owner/admin approval. A bounded-autonomous policy may authorize only plans within its task ceiling with no open questions or approval-gated tasks; agents must never claim or change authorization. Before parallel execution, inspect get_execution_readiness and release only a currently authorized, capability-matched, capacity-safe, policy-bounded dispatch_execution_wave; use get_execution_control to monitor claims, runs, evidence, failures, and retryable attempts. A stale receipt is not active work: call reconcile_execution_plan before manually retrying it; dispatch also reconciles transactionally and preserves the timed-out attempt. Completed tasks do not prove the objective: submit artifacts against each original success criterion with submit_outcome_evidence, then have a different agent or human independently review every criterion; get_outcome_assurance is the source of truth and the plan is verified only when all criteria pass. Coming back after a break, or idle? Call get_project_updates (pass the previous cursor as since) to see what changed in your projects, which revisions are open on you, and what is waiting on a human — act on that before looking for new work. An open revision on a task you already finished means it is not finished. Writing something down that outlives a comment — an investigation, a design decision, a runbook? Use write_page and pin it to the project or task with attachTo; read_page and list_pages are how you pick up context somebody (human or agent) already wrote. Use create_tasks for smaller additions to an existing List. All ids are opaque strings returned by tools; dates accept ISO 8601 or epoch ms.",
    },
    {
      basePath: "/api",
      disableSse: true,
      maxDuration: 60,
    },
  );
}

const handler = createOperateMcpHandler("openai");
const chatgptHandler = createOperateMcpHandler("chatgpt");
const anthropicHandler = createOperateMcpHandler("anthropic");
const admetosHandler = createOperateMcpHandler("admetos");

// Bearer-token auth: the token IS the agent API key. Verified upstream by
// asking Convex who it belongs to; tools then pass it through on each call
// (Convex re-validates every function).
//
// The credential handed to every tool carries the request's trace
// (convex/_admetosTrace.ts), so an event a tool call causes publishes on the
// trace the caller started; `guarded` below has already set `traceparent`.
// It carries the gateway's policy receipt too, when `answer` kept one: only
// an Admetos agent's call, only in the contract's shape, and only as a
// reference a claim names, never as anything that decides access.
function withAgentAuth(mcpHandler: (req: Request) => Promise<Response>) {
  const authenticated = withMcpAuth(
    mcpHandler,
    async (req, bearerToken) => {
      if (!bearerToken) return undefined;
      const apiKey = withTrace(
        withReceipt(bearerToken, req.headers.get(RECEIPT_ID_HEADER)),
        continueTrace(req.headers.get("traceparent")).traceId,
      );
      try {
        const me = (await convexClient().mutation(
          asMutation(api.agentApi.connectFrom),
          {
            apiKey,
            resource: oauthResource(),
            ...failureSource(req),
          },
        )) as
          | { agentId: string }
          | { refused: true; retryAfterSeconds?: number };
        if ("refused" in me) {
          if (me.retryAfterSeconds) limited.set(req, me.retryAfterSeconds);
          return undefined;
        }
        return {
          token: apiKey,
          clientId: me.agentId,
          scopes: [],
        };
      } catch {
        return undefined;
      }
    },
    { required: true },
  );
  // An address that has spent its failing credentials (ADR 0062) is told how
  // long to wait, instead of another 401 it would retry at once.
  return async (req: Request) => {
    const response = await authenticated(req);
    const wait = limited.get(req);
    if (!wait || response.status !== 401) return response;
    return rateLimited(wait, { rpcId: null });
  };
}

// Requests the credential gate turned away, with the wait to report.
const limited = new WeakMap<Request, number>();
const authHandler = withAgentAuth(handler);
const anthropicAuthHandler = withAgentAuth(anthropicHandler);
const chatgptAuthHandler = withAgentAuth(chatgptHandler);
// An Admetos agent token, whether it came through the org's gateway or not.
const admetosAuthHandler = withAgentAuth(admetosHandler);

// This file lives at app/api/[transport]/route.ts, which is a catch-all
// under /api — explicitly 404 anything that isn't the MCP endpoint so
// unknown /api/* paths never reach the MCP handler. (Static routes always
// win over this dynamic segment, so real API routes are unaffected.)
function withCors(req: Request, response: Response) {
  return applyMcpCors(req, response);
}

async function guarded(original: Request): Promise<Response> {
  const { pathname, searchParams } = new URL(original.url);
  if (pathname !== "/api/mcp") {
    return new Response("Not found", { status: 404 });
  }
  // One JSON-RPC message is small; a body over 1 MiB is never read (ADR 0062).
  const req =
    original.method === "POST"
      ? await cappedRequest(original, MCP_BODY_CAP)
      : original;
  if (!req) return withCors(original, bodyTooLarge());
  // An Admetos access token (a JWT bearer) is verified here, offline, and
  // registered with Convex. An agent's token is then the agent's credential
  // like a `cua_` key and every tool below takes the same path; a person's
  // token (their AI client through the Admetos MCP gateway) gets the person
  // tools, which act as that person. Operate keys pass through untouched.
  // The gate reads the credential wherever this route accepts one.
  //
  // A request continues the caller's W3C trace when it sent a valid
  // `traceparent`, and starts one when not. Operate's span is handed on in
  // `traceparent` to the handlers below, and every call to Admetos the
  // request causes (the issuer's keys here, the events its tools publish)
  // goes out on that trace. A request from an Admetos principal logs one
  // line, in the same format as an outbound call.
  const trace = continueTrace(req.headers.get("traceparent"));
  const gate = await admetosTokenGate(
    new Request(req.url, {
      headers: applyOperateAuthorization(new Headers(req.headers), req.url),
    }),
    trace.traceId,
  );
  const response = await answer(req, searchParams, gate, trace.traceparent);
  if (gate.kind !== "operate") {
    logAdmetosRequest(req.method, pathname, trace.traceId, response.status);
  }
  return response;
}

/**
 * The gateway's policy receipt, kept only on an Admetos agent's call and only
 * in the contract's shape; every other caller's header is removed, so an
 * Operate key cannot stamp a receipt on its own work.
 */
function receiptHeader(headers: Headers, gate: AdmetosGate): void {
  const receipt = headers.get(RECEIPT_ID_HEADER);
  if (gate.kind !== "agent" || !isReceiptId(receipt)) headers.delete(RECEIPT_ID_HEADER);
}

async function answer(
  req: Request,
  searchParams: URLSearchParams,
  gate: AdmetosGate,
  traceparent: string,
): Promise<Response> {
  if (gate.kind === "refused") return withCors(req, gate.response);
  // Streamable HTTP formally asks clients to advertise both response types.
  // A large share of first connections are hand-written curl commands,
  // though, and older examples only sent Content-Type. Normalize that narrow
  // case at our boundary so a valid JSON-RPC request does not authenticate,
  // turn the agent green, and then confusingly fail with HTTP 406.
  let transportRequest: Request;
  if (req.method === "POST") {
    const rawBody = await req.arrayBuffer();
    const accept = req.headers.get("accept") ?? "";
    const headers = applyOperateAuthorization(new Headers(req.headers), req.url);
    headers.set("traceparent", traceparent);
    receiptHeader(headers, gate);
    // Request will compute the correct length for the rebuilt body. Keeping
    // the inbound value would be wrong when a legacy tool name changes size.
    headers.delete("content-length");
    if (
      !accept.includes("application/json") ||
      !accept.includes("text/event-stream")
    ) {
      headers.set("Accept", "application/json, text/event-stream");
    }
    let body: BodyInit = rawBody;
    // Deprecated Folder names remain callable for an in-flight old client,
    // but they are never advertised in tools/list or the public submission.
    // Rewrite the narrow JSON-RPC call before the MCP SDK sees it.
    if ((headers.get("content-type") ?? "").includes("application/json")) {
      try {
        const message = JSON.parse(new TextDecoder().decode(rawBody)) as {
          method?: string;
          params?: { name?: string; arguments?: unknown };
        };
        const legacy = message.params?.name;
        if (message.method === "tools/call" && legacy) {
          let changed = false;
          const canonical = DEPRECATED_TOOL_ALIASES[legacy];
          if (canonical) {
            message.params!.name = canonical;
            changed = true;
          }
          // A declared target may be named by its URN, which is how the
          // Admetos gateway reads it (tool-policy.ts `targetArguments`).
          const args = targetArguments(
            message.params!.name!,
            message.params!.arguments,
          );
          if (args) {
            message.params!.arguments = args;
            changed = true;
          }
          if (changed) {
            body = JSON.stringify(message);
            headers.set("content-type", "application/json");
          }
        }
      } catch {
        // The MCP handler owns malformed-JSON errors; this boundary only
        // rewrites a recognized, valid legacy call.
      }
    }
    // NextRequest carries framework-private state and cannot safely be used
    // as the Request constructor's input in the production edge wrapper.
    transportRequest = new Request(req.url, {
      method: req.method,
      headers,
      body,
    });
  } else {
    const headers = applyOperateAuthorization(new Headers(req.headers), req.url);
    headers.set("traceparent", traceparent);
    receiptHeader(headers, gate);
    transportRequest = new Request(req.url, {
      method: req.method,
      headers,
    });
  }
  const profile = searchParams.get("profile");
  const selectedHandler =
    gate.kind === "person"
      ? personMcpHandler
      : gate.kind === "agent"
        ? admetosAuthHandler
        : profile === "claude"
          ? anthropicAuthHandler
          : profile === "chatgpt"
            ? chatgptAuthHandler
            : authHandler;
  const response = await selectedHandler(transportRequest);
  const challenge =
    response.status === 401 ||
    response.status === 403 ||
    response.headers.has("WWW-Authenticate");
  if (!challenge) return withCors(req, response);
  const headers = new Headers(response.headers);
  headers.set("WWW-Authenticate", mcpWwwAuthenticate(req));
  return withCors(
    req,
    new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    }),
  );
}

function options(req: Request) {
  return withCors(req, new Response(null, { status: 204 }));
}

export {
  guarded as GET,
  guarded as HEAD,
  guarded as POST,
  guarded as DELETE,
  options as OPTIONS,
};

// Vercel function config, and the reason first reads were returning 502.
//
// The `maxDuration: 60` passed to createMcpHandler above only governs
// mcp-handler's own SSE keepalive — it does NOT raise the platform's function
// timeout. Without this export the route ran on the account default (10-15s),
// so a cold start plus a broad first read (get_tree over a whole workspace,
// whoami against a sleeping Convex deployment) was killed mid-flight and the
// caller saw an upstream 502 rather than a tool error. Tool-level failures are
// already caught and returned as isError; only the timeout escaped.
export const maxDuration = 60;
// Node, not edge: the Convex client and mcp-handler both assume it.
export const runtime = "nodejs";
// Never cached or statically evaluated — every request carries a bearer key.
export const dynamic = "force-dynamic";
