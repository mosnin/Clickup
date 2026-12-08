import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// The stdio proxy (mcp/index.mjs) passes on what the hosted server says about
// itself, not only its tools: the instructions are how an agent learns to
// start, and the capabilities are what a client may rely on. It used to
// declare bare capabilities and drop the instructions.

const INSTRUCTIONS = "Call brief first.";
const KEY = "cua_proxy_test";
let upstream: { url: string; close: () => Promise<void> };

beforeAll(async () => {
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${KEY}`) {
      res.writeHead(401).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const msg = JSON.parse(body) as { id?: number; method: string };
    if (msg.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    const result =
      msg.method === "initialize"
        ? {
            protocolVersion: "2025-06-18",
            capabilities: { tools: { listChanged: true }, resources: { listChanged: true } },
            serverInfo: { name: "operate", version: "1" },
            instructions: INSTRUCTIONS,
          }
        : msg.method === "tools/list"
          ? { tools: [] }
          : {};
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as { port: number };
  upstream = {
    url: `http://127.0.0.1:${port}/api/mcp`,
    close: () => new Promise((done) => server.close(() => done())),
  };
});
afterAll(() => upstream.close());

describe("the stdio proxy", () => {
  it("passes on the hosted server's instructions and capabilities", async () => {
    const client = new Client({ name: "proxy-test", version: "1" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ["mcp/index.mjs", "--url", upstream.url, "--key", KEY],
        cwd: fileURLToPath(new URL("..", import.meta.url)),
      }),
    );
    try {
      expect(client.getInstructions()).toBe(INSTRUCTIONS);
      expect(client.getServerCapabilities()).toMatchObject({
        tools: { listChanged: true },
        resources: { listChanged: true },
      });
    } finally {
      await client.close();
    }
  });
});
