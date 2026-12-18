import { convexTest } from "convex-test";
import schema from "../../convex/schema";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { sha256Hex } from "../../convex/_agentAuth";

const modules = import.meta.glob("../../convex/**/*.*s");
const OWNER = { subject: "dispatch_owner", email: "owner@example.com" };
export const PLANNER_KEY = "cua_dispatch_planner";
export const BACKEND_KEY = "cua_dispatch_backend";
export const QA_KEY = "cua_dispatch_qa";

export async function setup() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      clerkId: OWNER.subject,
      email: OWNER.email,
      name: "Owner",
    });
    const workspaceId = await ctx.db.insert("workspaces", {
      name: "Dispatch Co",
      slug: "dispatch-co",
      ownerClerkId: OWNER.subject,
      createdAt: Date.now(),
    });
    await ctx.db.insert("memberships", {
      workspaceId,
      userClerkId: OWNER.subject,
      role: "owner",
      joinedAt: Date.now(),
    });
    const spaceId = await ctx.db.insert("spaces", {
      name: "HQ",
      parentType: "workspace",
      parentId: workspaceId,
      position: 0,
      createdByClerkId: OWNER.subject,
      createdAt: Date.now(),
    });
    const plannerId = await ctx.db.insert("agents", {
      name: "Planner",
      parentType: "workspace",
      parentId: workspaceId,
      status: "active",
      role: "member",
      capabilities: ["project-management"],
      maxConcurrentTasks: 2,
      createdByClerkId: OWNER.subject,
      createdAt: Date.now(),
    });
    const backendId = await ctx.db.insert("agents", {
      name: "Backend",
      parentType: "workspace",
      parentId: workspaceId,
      status: "active",
      role: "member",
      capabilities: ["typescript", "backend"],
      maxConcurrentTasks: 2,
      createdByClerkId: OWNER.subject,
      createdAt: Date.now(),
    });
    const qaId = await ctx.db.insert("agents", {
      name: "QA",
      parentType: "workspace",
      parentId: workspaceId,
      status: "active",
      role: "member",
      capabilities: ["quality-assurance"],
      maxConcurrentTasks: 1,
      createdByClerkId: OWNER.subject,
      createdAt: Date.now(),
    });
    for (const [agentId, key] of [
      [plannerId, PLANNER_KEY],
      [backendId, BACKEND_KEY],
      [qaId, QA_KEY],
    ] as const) {
      await ctx.db.insert("agentKeys", {
        agentId,
        keyHash: sha256Hex(key),
        keyPrefix: key.slice(0, 12),
        createdAt: Date.now(),
      });
    }
    return { workspaceId, spaceId, plannerId, backendId, qaId };
  });
  return { t, owner: t.withIdentity(OWNER), ...ids };
}

export function planArgs(
  spaceId: Id<"spaces">,
  backendId: Id<"agents">,
  qaId: Id<"agents">,
) {
  return {
    apiKey: PLANNER_KEY,
    idempotencyKey: "dispatch-plan-v1",
    spaceId,
    name: "Capability dispatch",
    objective: "Release only dependency-ready work to compatible agents.",
    sourceContext:
      "Build the backend first, then run two independent QA checks. Documentation needs a specialist who has not joined yet.",
    successCriteria: ["No incompatible agent can claim specialized work."],
    assumptions: [],
    openQuestions: ["Which production region should the rollout use?"],
    phases: [
      { ref: "build", name: "Build" },
      { ref: "verify", name: "Verify" },
    ],
    projects: [
      {
        ref: "platform",
        name: "Platform",
        phaseRef: "build",
        tasks: [
          {
            ref: "schema",
            title: "Build schema",
            requiredCapabilities: ["typescript"],
            assigneeIds: [backendId],
          },
          {
            ref: "docs",
            title: "Write operator docs",
            requiredCapabilities: ["documentation"],
          },
        ],
      },
      {
        ref: "verification",
        name: "Verification",
        phaseRef: "verify",
        tasks: [
          {
            ref: "test",
            title: "Run acceptance tests",
            requiredCapabilities: ["quality-assurance"],
            dependsOn: ["platform.schema"],
            assigneeIds: [qaId],
          },
          {
            ref: "audit",
            title: "Audit release evidence",
            requiredCapabilities: ["quality-assurance"],
            dependsOn: ["platform.schema"],
            assigneeIds: [qaId],
          },
        ],
      },
    ],
  };
}

export async function acknowledgePlanTask(
  t: ReturnType<typeof convexTest>,
  apiKey: string,
  taskId: Id<"tasks">,
) {
  const task = await t.query(api.agentApi.getTask, { apiKey, taskId });
  await t.mutation(api.agentApi.acknowledgeTaskContext, {
    apiKey,
    taskId,
    packets: task.contextPackets.map((packet) => ({
      packetId: packet.packetId,
      version: packet.version,
    })),
  });
}

export async function approvePlan(
  t: ReturnType<typeof convexTest>,
  planId: Id<"executionPlans">,
) {
  await t.withIdentity(OWNER).mutation(api.executionPlans.review, {
    planId,
    decision: "approved",
    note: "Reviewed dependencies, assignments, risks, and dispatch scope.",
  });
}

export async function capacityFixture(slots = 1) {
  const { t, owner, spaceId, backendId, qaId } = await setup();
  await t.run(async (ctx) => {
    await ctx.db.patch(backendId, { maxConcurrentTasks: slots });
  });

  async function plan(key: string, skills = ["typescript"]) {
    const manifest = await t.mutation(api.agentApi.createExecutionPlan, {
      ...planArgs(spaceId, backendId, qaId),
      name: "Review " + key,
      idempotencyKey: "plan-" + key,
      openQuestions: [],
      phases: [{ ref: "build", name: "Build" }],
      projects: [
        {
          ref: "changes",
          name: "Pending changes " + key,
          phaseRef: "build",
          tasks: skills.map((skill, i) => ({
            ref: "change" + i,
            title: "Change " + key + i,
            requiredCapabilities: [skill],
          })),
        },
      ],
    });
    await approvePlan(t, manifest.planId);
    const planId = manifest.planId;
    const args = { apiKey: PLANNER_KEY, planId };
    return {
      planId,
      taskId: manifest.tasks[0].taskId,
      taskIds: manifest.tasks.map((task) => task.taskId),
      preview: () => t.query(api.agentApi.getExecutionReadiness, args),
      dispatch: () =>
        t.mutation(api.agentApi.dispatchExecutionWave, {
          ...args,
          idempotencyKey: "wave-" + key,
        }),
    };
  }
  return { t, owner, plan, backendId, qaId };
}
