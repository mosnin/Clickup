import { defineTable } from "convex/server";
import { v } from "convex/values";

export const provider = v.union(
  v.literal("pipes"),
  v.literal("govern"),
  v.literal("poggle"),
);
export const endpoint = {
  workspaceId: v.id("workspaces"),
  spaceId: v.id("spaces"),
  org: v.string(),
  installation: v.string(),
  remoteScope: v.string(),
  epoch: v.number(),
};
export const envelope = {
  ...endpoint,
  version: v.literal(1),
  revision: v.number(),
  delivery: v.string(),
};
export const state = v.union(
  v.literal("active"),
  v.literal("paused"),
  v.literal("removed"),
);
export const result = v.union(
  v.literal("passed"),
  v.literal("failed"),
  v.literal("withdrawn"),
);
export const providerTables = {
  providerEvidence: defineTable({
    workId: v.id("providerWork"),
    input: v.string(),
    serial: v.number(),
    hash: v.string(),
    linkRevision: v.number(),
    reference: v.string(),
    result,
    expires: v.number(),
    at: v.number(),
    disputed: v.boolean(),
  }).index("by_input", ["workId", "input", "serial"]),

  providerDecisions: defineTable({
    workId: v.id("providerWork"),
    serial: v.number(),
    route: v.string(),
    mandate: v.string(),
    hash: v.string(),
    at: v.number(),
    permission: v.optional(
      v.object({
        assignmentId: v.id("executionAssignments"),
        principal: v.id("agents"),
        generation: v.number(),
        action: v.string(),
        intent: v.string(),
        commitmentRevision: v.number(),
        policyVersion: v.number(),
        expires: v.number(),
        minor: v.number(),
        currency: v.string(),
      }),
    ),
    spentAt: v.optional(v.number()),
    releasedAt: v.optional(v.number()),
  }).index("by_work", ["workId", "serial"]),
  providerSpend: defineTable({
    commitmentId: v.id("commitments"),
    minor: v.number(),
    currency: v.string(),
  }).index("by_commitment", ["commitmentId"]),

  providerDeliveries: defineTable({
    linkId: v.id("providerLinks"),
    delivery: v.string(),
    hash: v.string(),
    at: v.number(),
  }).index("by_delivery", ["linkId", "delivery"]),
  providerWork: defineTable({
    pipes: v.id("providerLinks"),
    govern: v.id("providerLinks"),
    poggle: v.id("providerLinks"),
    workspaceId: v.id("workspaces"),
    spaceId: v.id("spaces"),
    planId: v.id("executionPlans"),
    taskId: v.id("tasks"),
    handoffId: v.id("executionHandoffs"),
    commitmentId: v.id("commitments"),
    criterionId: v.string(),
    subjectRevision: v.string(),
    procedure: v.string(),
    due: v.number(),
    occurrence: v.string(),
    hash: v.string(),
    at: v.number(),
  })
    .index("by_task", ["taskId"])
    .index("by_occurrence", ["pipes", "occurrence"])
    .index("by_commitment", ["commitmentId", "criterionId"]),

  providerLinks: defineTable({
    ...endpoint,
    provider,
    version: v.literal(1),
    revision: v.number(),
    state,
    at: v.number(),
  })
    .index("by_space", ["spaceId", "provider"])
    .index("by_remote", ["provider", "org", "installation", "remoteScope"]),
  providerChanges: defineTable({
    linkId: v.id("providerLinks"),
    revision: v.number(),
    state,
    actor: v.string(),
    reason: v.string(),
    at: v.number(),
  }).index("by_link", ["linkId", "revision"]),
};
