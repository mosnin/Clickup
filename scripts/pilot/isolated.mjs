// Only the disposable local database gets the fixture functions. Never accept
// a deployment URL, caller credentials, or a project environment file.
import { randomBytes } from "node:crypto";
import {
  cpSync,
  existsSync,
  readFileSync,
  readdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { ConvexHttpClient } from "convex/browser";

const local = "127.0.0.1";
export const random = () => randomBytes(32).toString("hex");
async function port() {
  const socket = createServer().listen(0, local);
  await once(socket, "listening");
  const p = socket.address().port;
  await new Promise((done) => socket.close(done));
  return p;
}
export async function isolated(run) {
  if (!process.env.OPERATE_LOCAL_BINARY)
    throw Error(
      "Set OPERATE_LOCAL_BINARY to the local Convex backend executable",
    );
  const bin = resolve(process.env.OPERATE_LOCAL_BINARY);
  const directory = mkdtempSync(resolve("node_modules/operate-trial-"));
  const instance = [
    "--instance-name",
    "operate" + random().slice(0, 8),
    "--instance-secret",
    random(),
  ];
  const servicePort = await port();
  const httpPort = await port();
  const url = "http://" + local + ":" + servicePort,
    site = "http://" + local + ":" + httpPort;
  const env = {
    PATH: process.env.PATH,
    HOME: directory,
    CI: "1",
    DO_NOT_TRACK: "1",
    CONVEX_DISABLE_TELEMETRY: "1",
    TOKIO_WORKER_THREADS: "2",
    RAYON_NUM_THREADS: "2",
    RUST_LOG: "error",
  };
  const cli = resolve("node_modules/.bin/convex");
  let backend;
  async function stop() {
    if (backend?.exitCode === null && backend.signalCode === null) {
      const closed = once(backend, "exit");
      backend.kill("SIGTERM");
      await closed;
    }
  }
  async function start() {
    backend = spawn(
      bin,
      [
        ...instance,
        "--disable-beacon",
        "--interface",
        local,
        "--port",
        String(servicePort),
        "--site-proxy-port",
        String(httpPort),
      ],
      { cwd: directory, env, stdio: ["ignore", "ignore", "inherit"] },
    );
    backend.on("exit", (code, signal) => {
      if (signal !== "SIGTERM" && code !== 0)
        console.error("Local backend stopped", code, signal);
    });
    for (let i = 0; i < 160; i++) {
      if (backend.exitCode !== null) throw Error("Local engine stopped");
      try {
        if ((await fetch(url + "/version")).ok) return;
      } catch {}
      await delay(100);
    }
    throw Error("Local engine did not start");
  }
  try {
    const admin = execFileSync(bin, ["keygen", "admin-key", ...instance], {
      env,
      encoding: "utf8",
    }).trim();
    const client = (subject) => {
      const db = new ConvexHttpClient(url, { logger: false });
      db.setAdminAuth(
        admin,
        subject
          ? {
              subject,
              issuer: "https://fixture.invalid",
              tokenIdentifier: "https://fixture.invalid|" + subject,
            }
          : undefined,
      );
      return db;
    };
    cpSync("convex", join(directory, "convex"), { recursive: true });
    cpSync(
      "scripts/pilot/seed.ts.txt",
      join(directory, "convex", "pilotSeed.ts"),
    );
    cpSync("src", join(directory, "src"), { recursive: true });
    cpSync("package.json", join(directory, "package.json"));
    // Isolated identities come from the local test client. No identity provider or scheduled job runs in this copy.
    for (const file of ["auth.config.ts", "crons.ts"])
      rmSync(join(directory, "convex", file), { force: true });
    // Exclude outbound mail, webhooks and other Node actions from the disposable instance.
    const functions = join(directory, "convex");
    for (const file of readdirSync(functions, { recursive: true })) {
      if (
        file.endsWith(".ts") &&
        /^["']use node["']/m.test(readFileSync(join(functions, file), "utf8"))
      )
        rmSync(join(functions, file));
    }
    // Satisfy the scheduler only for outbound notifications. Delivery, evidence,
    // receiver I/O and reservations under test must never use these sinks.
    const silent = (names) =>
      'import {internalAction} from "./_generated/server";\n' +
      names
        .map(
          (n) =>
            "export const " + n + "=internalAction({handler:async()=>null});",
        )
        .join("\n");
    writeFileSync(
      join(functions, "ai.ts"),
      silent(["indexTask", "dropEmbeddings"]),
    );
    writeFileSync(
      join(functions, "notifications.ts"),
      silent([
        "sendAssignmentEmail",
        "sendApprovalEmail",
        "postSlack",
        "sendMentionEmail",
      ]),
    );
    const channel = readFileSync("convex/realtime.ts", "utf8").match(
      /export function scopeChannel[^}]+\}[^\n]*\n\}/,
    )[0];
    writeFileSync(
      join(functions, "realtime.ts"),
      channel + "\n" + silent(["publish", "publishFromClient"]),
    );
    // Bundle only the exercised modules and their static dependencies.
    const keep = new Set();
    function follow(file) {
      if (keep.has(file) || !existsSync(join(functions, file))) return;
      keep.add(file);
      for (const match of readFileSync(join(functions, file), "utf8").matchAll(
        /from\s+["']\.\/([\w/]+)["']/g,
      )) {
        if (!match[1].startsWith("_generated"))
          follow(join(dirname(file), match[1] + ".ts"));
      }
    }
    for (const name of [
      "agentApi",
      "schema",
      "executionPlans",
      "executionDispatch",
      "providers",
      "commitments",
      "executionEffects",
      "executionRecovery",
      "http",
      "providerIntake",
      "providerEvidence",
      "providerAuthority",
      "pilotSeed",
      "notifications",
      "ai",
      "realtime",
      "operations",
    ])
      follow(name + ".ts");
    for (const file of readdirSync(functions))
      if (file.endsWith(".ts") && !keep.has(file))
        rmSync(join(functions, file));
    writeFileSync(
      join(directory, ".env.local"),
      "CONVEX_SELF_HOSTED_URL=" +
        url +
        "\nCONVEX_SELF_HOSTED_ADMIN_KEY=" +
        admin +
        "\n",
      { mode: 0o600 },
    );
    const configure = (...args) =>
      execFileSync(cli, args, {
        cwd: directory,
        env,
        stdio: ["ignore", "ignore", args[0] === "env" ? "ignore" : "inherit"],
        timeout: 180000,
      });
    await start();
    configure(
      "dev",
      "--once",
      "--typecheck",
      "disable",
      "--codegen",
      "disable",
    );
    await run({
      client,
      site,
      directory,
      configure,
      restart: async () => {
        await stop();
        await start();
      },
    });
  } finally {
    await stop();
    rmSync(directory, { recursive: true, force: true });
  }
}
