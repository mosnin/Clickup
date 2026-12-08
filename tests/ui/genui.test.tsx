import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { queryResults, resetHarness, toastCalls } from "./harness";
import { MessageBody } from "@/components/dashboard/message-body";
import { renderers } from "@/components/genui/render";
import { CheckBlock, TableBlock } from "@/components/genui/blocks";
import { build, CORE_NAMES, OPERATE_COMPONENTS } from "@/lib/genui/client";

// Cards under an agent's words (Podium's docs/GENUI.md). jsdom can't say whether a card reads
// well (the gallery shots are for that); it can say what a card is allowed to
// do: draw from the closed vocabulary, speak only by posting as the viewer,
// and show a task only when the server says the viewer may see it.

const ROOT = join(__dirname, "../..");
const src = (p: string) => readFileSync(join(ROOT, p), "utf8");

const card = (program: string) => ({ type: "genui" as const, v: 1 as const, program });

beforeEach(() => resetHarness());

describe("a table in a narrow card", () => {
  it("draws each row as a record (title, then label and value pairs) and keeps the table for a wide card", () => {
    const { container } = render(
      <TableBlock columns={["Ticket", "Owner", "Hits"]} rows={[["Retry storm on /v2/orders", "Scout", 1840], ["Stale cache headers", null, 312]]} />,
    );
    const records = container.querySelector("ul")!;
    expect(records.className).toContain("@lg:hidden");
    const items = [...records.querySelectorAll("li")].map((li) => [...li.querySelectorAll("div, dt, dd")].filter((e) => !e.classList.contains("contents")).map((e) => e.textContent));
    expect(items).toEqual([
      ["Retry storm on /v2/orders", "Owner", "Scout", "Hits", "1840"],
      ["Stale cache headers", "Owner", "–", "Hits", "312"],
    ]);
    const wide = container.querySelector("table")!.parentElement!;
    expect(wide.className).toContain("@lg:block");
    expect([...container.querySelectorAll("th")].map((t) => t.textContent)).toEqual(["Ticket", "Owner", "Hits"]);
  });
});

describe("separators", () => {
  it("puts a check's owner on its own muted line, and never joins parts with a dot", () => {
    render(<CheckBlock text="Patch retry backoff" done={false} owner="Scout" />);
    const owner = screen.getByText("Scout");
    expect(owner.className).toMatch(/\bblock\b.*text-muted-foreground/);
    expect(src("src/components/genui/blocks.tsx")).not.toContain("·");
  });
});

describe("a card under a message", () => {
  it("draws the card under the words, and replies post as the viewer", async () => {
    const send = vi.fn(async () => {});
    render(
      <MessageBody
        body="Deploy 412 is out."
        ui={card(`root = Card([s, r], "Deploy 412")\ns = Status("api-gateway", "done", "Out everywhere")\nr = Replies([Reply("Show the timeline")])`)}
        onCardReply={send}
      />,
    );
    expect(screen.getByText("Deploy 412 is out.")).toBeTruthy();
    expect(await screen.findByText("api-gateway")).toBeTruthy();
    expect(screen.getByText("Done")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show the timeline" }));
    await waitFor(() => expect(send).toHaveBeenCalledWith("Show the timeline"));
  });

  it("draws nothing extra without a reply path, or for something that isn't a card", () => {
    const { container } = render(<MessageBody body="Hi" ui={{ type: "notes", program: "x" }} onCardReply={async () => {}} />);
    expect(container.querySelector("[data-genui]")).toBeNull();
    render(<MessageBody body="Hi" ui={card(`root = Card([Text("x")])`)} />);
    expect(document.querySelector("[aria-hidden].bento")).toBeNull();
  });

  it("a form posts its answers as one reply", async () => {
    const send = vi.fn(async () => {});
    render(<MessageBody body="Two answers?" ui={card(`root = Card([f])\nf = Form([Input("who", "Who owns it?")], "Send answers")`)} onCardReply={send} />);
    fireEvent.change(await screen.findByLabelText("Who owns it?"), { target: { value: "Leo" } });
    fireEvent.click(screen.getByRole("button", { name: "Send answers" }));
    await waitFor(() => expect(send).toHaveBeenCalledWith("Who owns it?: Leo"));
    expect(toastCalls).toHaveLength(0);
  });

  it("an unsafe link is text, never an anchor", async () => {
    render(<MessageBody body="See" ui={card(`root = Card([l])\nl = Link("Runbook", "javascript:alert(1)")`)} onCardReply={async () => {}} />);
    expect(await screen.findByText(/Runbook/)).toBeTruthy();
    expect(document.querySelector("a[href^='javascript']")).toBeNull();
  });
});

describe("the Task card", () => {
  it("shows the server's task, or says it isn't available", async () => {
    queryResults["tasks.card"] = { title: "Patch retry backoff", status: { name: "In Progress", category: "in_progress" }, dueDate: null, href: "/dashboard/l/l1/t/t1" };
    render(<MessageBody body="This one." ui={card(`root = Card([t])\nt = Task("t1")`)} onCardReply={async () => {}} />);
    const link = await screen.findByRole("link", { name: /Patch retry backoff/ });
    expect(link.getAttribute("href")).toBe("/dashboard/l/l1/t/t1");
    resetHarness();
    queryResults["tasks.card"] = null;
    render(<MessageBody body="That one." ui={card(`root = Card([t])\nt = Task("t2")`)} onCardReply={async () => {}} />);
    expect(await screen.findByText("This task isn't available.")).toBeTruthy();
  });
});

describe("the boundary, read from the source", () => {
  const dir = "src/components/genui";
  const files = readdirSync(join(ROOT, dir)).map((f) => `${dir}/${f}`);

  it("renders every name in the vocabulary and nothing else", () => {
    const names = build((c) => ({ name: c.name, ref: c.props }), {}, OPERATE_COMPONENTS).components.map((c) => c.name);
    expect(Object.keys(renderers).sort()).toEqual([...names].sort());
    expect(names).toEqual(expect.arrayContaining([...CORE_NAMES]));
  });

  it("injects no HTML, gives the renderer no tools, and never uses OpenUI's stock components", () => {
    for (const f of [...files, "src/components/dashboard/message-body.tsx"]) {
      // Comments may name the rule (message-body.tsx says it has none); code may not use it.
      const code = src(f).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      expect(code, f).not.toMatch(/dangerouslySetInnerHTML|innerHTML/);
    }
    expect(src(`${dir}/render.tsx`)).toMatch(/toolProvider=\{null\}/);
    const all = execAll(ROOT);
    expect(all.filter((f) => /@openuidev\/react-ui/.test(src(f)))).toEqual([]);
    expect(all.filter((f) => /@openuidev\/react-lang/.test(src(f)))).toEqual([`${dir}/render.tsx`]);
  });

  it("keeps the eager entry light: the renderer and blocks load on demand", () => {
    const entry = src(`${dir}/index.tsx`);
    expect(entry).not.toMatch(/from "\.\/(render|blocks|task)"/);
    expect(entry).toMatch(/import\("\.\/render"\)/);
  });
});

/** Every .ts/.tsx under src/. */
function execAll(root: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
      const p = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(p);
      else if (/\.tsx?$/.test(e.name)) out.push(p);
    }
  };
  walk("src");
  return out;
}
