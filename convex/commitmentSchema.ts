import { defineTable } from "convex/server";
import { v } from "convex/values";

export const source = v.union(
  v.object({ kind: v.literal("task"), id: v.id("tasks") }),
  v.object({ kind: v.literal("plan"), id: v.id("executionPlans") }),
);
export const terms = v.object({
  objective: v.string(),
  ownerId: v.string(),
  deadline: v.number(),
  timeZone: v.string(),
  importance: v.union(v.literal("normal"), v.literal("protected")),
  constraints: v.array(v.string()),
  budget: v.object({ minor: v.number(), currency: v.string() }),
  horizonMs: v.number(),
  requirements: v.array(
    v.object({
      id: v.string(),
      taskId: v.id("tasks"),
      criterion: v.string(),
      subjectRevision: v.string(),
      evidence: v.string(),
      reviewerId: v.string(),
    }),
  ),
});
export const commitmentTables = {
  operationLog: defineTable({
    workspaceId: v.id("workspaces"),
    commitmentId: v.id("commitments"),
    revision: v.number(),
    key: v.string(),
    action: v.union(
      v.literal("acknowledge"),
      v.literal("snooze"),
      v.literal("resume"),
      v.literal("challenge"),
      v.literal("reopen"),
      v.literal("reassign"),
      v.literal("cancel"),
    ),
    actor: v.string(),
    title: v.string(),
    criterionId: v.optional(v.string()),
    reason: v.optional(v.string()),
    target: v.optional(v.id("agents")),
    generation: v.optional(v.number()),
    basis: v.string(),
    at: v.number(),
    until: v.optional(v.number()),
    requestId: v.string(),
    digest: v.string(),
  })
    .index("by_key", ["key"])
    .index("by_request", ["commitmentId", "requestId"])
    .index("by_commitment", ["commitmentId"]),
  commitmentSettings: defineTable({
    workspaceId: v.id("workspaces"),
    enabled: v.boolean(),
    linkVersion: v.optional(v.number()),
    cursor: v.optional(v.string()),
    changedBy: v.string(),
    changedAt: v.number(),
  }).index("by_workspace", ["workspaceId"]),
  commitmentLinks: defineTable({
    commitmentId: v.id("commitments"),
    workspaceId: v.id("workspaces"),
    taskId: v.id("tasks"),
  })
    .index("by_commitment", ["commitmentId"])
    .index("by_task", ["workspaceId", "taskId"]),
  commitmentRevisions: defineTable({
    commitmentId: v.id("commitments"),
    revision: v.number(),
    terms,
    epochs: v.array(v.object({ id: v.string(), since: v.number() })),
    affected: v.array(v.string()),
    reason: v.string(),
    actor: v.string(),
    at: v.number(),
    requestId: v.string(),
    digest: v.string(),
  })
    .index("by_revision", ["commitmentId", "revision"])
    .index("by_request", ["commitmentId", "requestId"]),
  commitmentEvents: defineTable({
    commitmentId: v.id("commitments"),
    revision: v.number(),
    requestId: v.string(),
    digest: v.string(),
    actor: v.string(),
    at: v.number(),
    kind: v.union(
      v.literal("review"),
      v.literal("acceptance"),
      v.literal("outcome"),
    ),
    criterionId: v.optional(v.string()),
    subject: v.optional(v.string()),
    reference: v.optional(v.string()),
    verdict: v.optional(v.union(v.literal("passed"), v.literal("failed"))),
    disputed: v.optional(v.boolean()),
    basis: v.optional(v.string()),
    acceptanceId: v.optional(v.id("commitmentEvents")),
    previousId: v.optional(v.id("commitmentEvents")),
    result: v.optional(
      v.union(v.literal("met"), v.literal("missed"), v.literal("unknown")),
    ),
  })
    .index("by_request", ["commitmentId", "requestId"])
    .index("by_history", ["commitmentId"])
    .index("by_verdict", ["commitmentId", "kind", "criterionId"])
    .index("by_acceptance", ["commitmentId", "acceptanceId"]),
  commitments: defineTable({
    hasProviderWork: v.optional(v.boolean()),
    workspaceId: v.id("workspaces"),
    spaceId: v.id("spaces"),
    source,
    terms,
    revision: v.number(),
    requestId: v.string(),
    digest: v.string(),
    createdBy: v.string(),
    createdAt: v.number(),
  })
    .index("by_workspace", ["workspaceId"])
    .index("by_space", ["spaceId"])
    .index("by_source", ["source.id"])
    .index("by_request", ["workspaceId", "requestId"]),
};
