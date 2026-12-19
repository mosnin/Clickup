import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

// Local fixture, deliberately no upstream URLs. Only the first process may send.
// A second process can only look up what survived by the stable action key.
export async function lostAck(directory, effect, reboot) {
  const path = join(directory, "receiver.db");
  const key = effect.actionKey;
  let sends = 0;
  async function start() {
    const db = new DatabaseSync(path);
    db.exec(
      "CREATE TABLE IF NOT EXISTS writes (id TEXT PRIMARY KEY, proof TEXT NOT NULL)",
    );
    const server = createServer(async (req, res) => {
      const id = decodeURIComponent(req.url.slice(1));
      if (req.method === "POST") {
        let s = "";
        for await (const chunk of req) s += chunk;
        sends++;
        db.prepare("INSERT OR IGNORE INTO writes VALUES (?,?)").run(id, s);
        req.socket.destroy(); // commit succeeded, response lost
        return;
      }
      const proof = db
        .prepare("SELECT proof FROM writes WHERE id=?")
        .get(id)?.proof;
      res.writeHead(proof ? 200 : 404);
      res.end(proof);
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    const url =
      "http://127.0.0.1:" +
      server.address().port +
      "/" +
      encodeURIComponent(key);
    return {
      db,
      url,
      stop: async () => {
        await new Promise((done) => server.close(done));
        db.close();
      },
    };
  }
  const first = await start();
  const { workspaceId, receiver, actionKey, requestDigest, sequence } = effect;
  const proof = {
    workspaceId,
    receiver,
    actionKey,
    requestDigest,
    sequence,
    verdict: "confirmed",
    reference: "local/receipt1",
  };
  let lost = false;
  try {
    await promisify(execFile)(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'try{await fetch(process.argv[1],{method:"POST",body:process.argv[2]})}catch{process.exit(42)}',
        first.url,
        JSON.stringify(proof),
      ],
      { timeout: 8000 },
    );
  } catch (e) {
    lost = e.code === 42;
  } finally {
    await first.stop();
  }
  if (!lost || sends !== 1)
    throw Error("Missing committed write with dropped response");
  await reboot();
  const second = await start();
  try {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'const reply=await fetch(process.argv[1]);if(!reply.ok)throw Error("Unknown"); console.log(await reply.text())',
        second.url,
      ],
      { timeout: 8000 },
    );
    const writes = second.db
      .prepare("SELECT count(*) AS n FROM writes")
      .get().n;
    return { proof: JSON.parse(stdout), sends, writes };
  } finally {
    await second.stop();
  }
}
