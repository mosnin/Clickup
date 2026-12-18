"use node";

import { ConvexError, v } from "convex/values";
import OpenAI from "openai";
import { action, internalAction } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { clipText as clip, tiptapToText } from "./_docText";
import { markdownToText } from "./_markdown";

// All OpenAI calls live here so the rest of the codebase doesn't depend
// on the SDK. Set OPENAI_API_KEY on the Convex deployment via
//   npx convex env set OPENAI_API_KEY sk-...
//
// Models:
//   - text-embedding-3-small for indexing + search (1536 dims, $0.02/1M)
//   - gpt-4o-mini for chat/generation (cheap default; bump as needed)
const EMBEDDING_MODEL = "text-embedding-3-small";
const CHAT_MODEL = "gpt-4o-mini";

// What one person's request may carry to the model. Each is far above what
// the app sends; the bound is on what a script could send.
const MAX_QUESTION_CHARS = 1_000;
const MAX_PROMPT_CHARS = 4_000;
const MAX_CONTEXT_CHARS = 12_000;
const MAX_TITLE_CHARS = 300;

// How many sources an answer is built from, and how many nearest matches are
// read to find them.
const BRAIN_SOURCES = 6;
const BRAIN_CANDIDATES = 48;

function makeClient(): OpenAI | null {
  const key = process.env.OPENAI_API_KEY;
  // AI enrichment is optional in local/test deployments.
  if (!key) return null;
  return new OpenAI({ apiKey: key });
}

// --- Embedding helpers ----------------------------------------------------

// Both helpers live in _docText.ts so the default-runtime queries in
// agentApi.ts can use the same extraction this Node action does. Two copies
// would drift, and the copy an agent reads has to match the copy we index.

// --- Index actions: called from mutations via ctx.scheduler --------------

export const indexDocument = internalAction({
  args: { docId: v.id("docs") },
  handler: async (ctx, { docId }) => {
    const client = makeClient();
    if (!client) return;
    const doc = await ctx.runQuery(internal.aiDb._getDocForIndex, { docId });
    if (!doc) return;
    const text = `${doc.title}\n\n${tiptapToText(doc.content)}`.trim();
    if (!text) return;
    const truncated = clip(text, 8000);
    const embedding = await client.embeddings.create({
      model: EMBEDDING_MODEL,
      input: truncated,
    });
    await ctx.runMutation(internal.aiDb._upsertEmbedding, {
      parentType: "doc",
      parentId: docId,
      scopeType: doc.scopeType,
      scopeId: doc.scopeId,
      textPreview: clip(text, 240),
      embedding: embedding.data[0].embedding,
    });
  },
});

export const indexTask = internalAction({
  args: { taskId: v.id("tasks") },
  handler: async (ctx, { taskId }) => {
    const client = makeClient();
    if (!client) return;
    const task = await ctx.runQuery(internal.aiDb._getTaskForIndex, { taskId });
    if (!task) return;
    const text = `${task.title}\n\n${task.description ?? ""}`.trim();
    if (!text) return;
    const embedding = await client.embeddings.create({
      model: EMBEDDING_MODEL,
      input: clip(text, 8000),
    });
    await ctx.runMutation(internal.aiDb._upsertEmbedding, {
      parentType: "task",
      parentId: taskId,
      scopeType: task.scopeType,
      scopeId: task.scopeId,
      textPreview: clip(text, 240),
      embedding: embedding.data[0].embedding,
    });
  },
});

// Pages carry markdown, not Tiptap JSON, and the caller already has the
// text — so unlike indexDocument this takes the content rather than
// re-reading it, saving a round trip on every keystroke-debounced save.
export const indexPage = internalAction({
  args: {
    pageId: v.id("pages"),
    title: v.string(),
    text: v.string(),
    scopeType: v.union(v.literal("user"), v.literal("workspace")),
    scopeId: v.string(),
  },
  handler: async (ctx, args) => {
    const client = makeClient();
    if (!client) return;
    const body = `${args.title}\n\n${markdownToText(args.text)}`.trim();
    if (!body) {
      await ctx.runMutation(internal.aiDb._dropEmbeddings, {
        parentType: "page",
        parentId: args.pageId,
      });
      return;
    }
    const embedding = await client.embeddings.create({
      model: EMBEDDING_MODEL,
      input: clip(body, 8000),
    });
    await ctx.runMutation(internal.aiDb._upsertEmbedding, {
      parentType: "page",
      parentId: args.pageId,
      scopeType: args.scopeType,
      scopeId: args.scopeId,
      textPreview: clip(body, 400),
      embedding: embedding.data[0].embedding,
    });
  },
});

// Indexing deliberation.
//
// Takes the text rather than re-reading the row, like indexPage and for the
// same reason. The floor is applied by the CALLER (createMessageCore) so a
// message that does not qualify never schedules an action at all — checking
// here would mean paying for the scheduler hop on every "ok".
export const indexMessage = internalAction({
  args: {
    messageId: v.id("messages"),
    text: v.string(),
    scopeType: v.union(v.literal("user"), v.literal("workspace")),
    scopeId: v.string(),
  },
  handler: async (ctx, args) => {
    const client = makeClient();
    if (!client) return;
    const body = args.text.trim();
    if (!body) return;
    const embedding = await client.embeddings.create({
      model: EMBEDDING_MODEL,
      input: clip(body, 8000),
    });
    await ctx.runMutation(internal.aiDb._upsertEmbedding, {
      parentType: "message",
      parentId: args.messageId,
      scopeType: args.scopeType,
      scopeId: args.scopeId,
      textPreview: clip(body, 400),
      embedding: embedding.data[0].embedding,
    });
  },
});

export const dropEmbeddings = internalAction({
  args: {
    parentType: v.union(
      v.literal("doc"),
      v.literal("task"),
      v.literal("page"),
      v.literal("message"),
    ),
    parentId: v.string(),
  },
  handler: async (ctx, args) => {
    await ctx.runMutation(internal.aiDb._dropEmbeddings, args);
  },
});

// The internal queries/mutations these actions rely on live in aiDb.ts —
// this file is Node runtime ("use node"), which may only define actions.

// --- Public AI actions ---------------------------------------------------

type BrainSource = {
  parentType: "doc" | "task" | "page" | "message";
  parentId: string;
  textPreview: string;
};
type BrainResult = { answer: string; sources: BrainSource[] };

export const brainSearch = action({
  args: {
    scopeType: v.union(v.literal("user"), v.literal("workspace")),
    scopeId: v.string(),
    query: v.string(),
  },
  handler: async (
    ctx,
    { scopeType, scopeId, query },
  ): Promise<BrainResult> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new ConvexError("Not authenticated");

    // Authorize the scope before doing any work.
    if (scopeType === "user") {
      if (scopeId !== identity.subject) throw new ConvexError("Forbidden");
    } else {
      const ok = await ctx.runQuery(internal.aiDb._isWorkspaceMember, {
        workspaceId: scopeId as Id<"workspaces">,
      });
      if (!ok) throw new ConvexError("Forbidden");
    }

    const client = makeClient();
    if (!client) {
      return {
        answer: "AI is not configured on this server.",
        sources: [],
      };
    }

    await ctx.runMutation(internal.aiDb._takeHumanAiCall, {});
    query = query.slice(0, MAX_QUESTION_CHARS);

    const queryEmbedding = await client.embeddings.create({
      model: EMBEDDING_MODEL,
      input: query,
    });
    const vector = queryEmbedding.data[0].embedding;

    // Convex vector search filters only allow a single equality. scopeId
    // is uniquely identifying on its own — Clerk subject IDs and Convex
    // workspace IDs never collide — so filtering by scopeId is enough to
    // contain results to the requested boundary.
    //
    // More candidates than sources: the hits are checked against private
    // spaces after the search, and ones this person cannot open must not use
    // up the places their own work would have taken.
    const hits = await ctx.vectorSearch("embeddings", "by_embedding", {
      vector,
      limit: BRAIN_CANDIDATES,
      filter: (q) => q.eq("scopeId", scopeId),
    });

    const rows = await ctx.runQuery(internal.aiDb._embeddingsByIds, {
      ids: hits.map((h) => h._id),
    });
    // The vector filter is the workspace; private spaces inside it are not.
    // Only what this person could open reaches the answer or the model.
    const visible: BrainSource[] = await ctx.runQuery(
      internal.aiDb._filterHitsForViewer,
      {
        hits: rows.map(
          (r: Doc<"embeddings">): BrainSource => ({
            parentType: r.parentType,
            parentId: r.parentId,
            textPreview: r.textPreview,
          }),
        ),
      },
    );
    const sources = visible.slice(0, BRAIN_SOURCES);

    if (sources.length === 0) {
      return {
        answer:
          "I couldn't find anything in your workspace that matches that question.",
        sources,
      };
    }

    const context = sources
      .map(
        (s: BrainSource, i: number) =>
          `[${i + 1}] (${s.parentType}) ${s.textPreview.replace(/\n/g, " ")}`,
      )
      .join("\n");
    const completion = await client.chat.completions.create({
      model: CHAT_MODEL,
      messages: [
        {
          role: "system",
          content:
            "You are an assistant inside a project-management tool. Answer the user's question using ONLY the provided sources. If the sources don't cover it, say so. Cite sources inline like [1].",
        },
        {
          role: "user",
          content: `Sources:\n${context}\n\nQuestion: ${query}`,
        },
      ],
      max_tokens: 600,
    });

    return {
      answer:
        completion.choices[0]?.message?.content?.trim() ??
        "(No response)",
      sources,
    };
  },
});

export const writerContinue = action({
  args: { prompt: v.string(), context: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new ConvexError("Not authenticated");
    const client = makeClient();
    if (!client) {
      return "AI is not configured on this server.";
    }
    await ctx.runMutation(internal.aiDb._takeHumanAiCall, {});
    const prompt = args.prompt.slice(0, MAX_PROMPT_CHARS);
    // The end of the document is what a continuation needs.
    const context = args.context?.slice(-MAX_CONTEXT_CHARS);
    const completion = await client.chat.completions.create({
      model: CHAT_MODEL,
      messages: [
        {
          role: "system",
          content:
            "You are an inline writing assistant. Continue the user's document in the same voice. Output prose only, no preamble, no quotation marks, no markdown headings unless the document already uses them.",
        },
        ...(context
          ? [
              {
                role: "user" as const,
                content: `Document so far:\n${context}`,
              },
            ]
          : []),
        { role: "user", content: prompt },
      ],
      max_tokens: 400,
    });
    return completion.choices[0]?.message?.content?.trim() ?? "";
  },
});

export const taskAutofill = action({
  args: { title: v.string() },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new ConvexError("Not authenticated");
    const client = makeClient();
    if (!client) {
      return { description: "" };
    }
    await ctx.runMutation(internal.aiDb._takeHumanAiCall, {});
    const title = args.title.slice(0, MAX_TITLE_CHARS);
    const completion = await client.chat.completions.create({
      model: CHAT_MODEL,
      messages: [
        {
          role: "system",
          content:
            "You expand task titles into a 1–3 sentence description that explains the work. Be concrete, no fluff. Output description only, no headings.",
        },
        { role: "user", content: `Task title: ${title}` },
      ],
      max_tokens: 200,
    });
    return {
      description:
        completion.choices[0]?.message?.content?.trim() ?? "",
    };
  },
});
