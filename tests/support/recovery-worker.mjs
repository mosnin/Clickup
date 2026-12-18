// Disposable worker. Only the parent test owns the Convex fixture and
// receiver ledger. No run state or credential crosses a process restart.
import { once } from "node:events";

async function call(op, payload) {
  const answer = once(process, "message");
  process.send({ op, payload });
  const [{ value }] = await answer;
  return value;
}

async function deliver(prior) {
  const command = await call("begin", prior);
  if (!command.shouldSend) throw Error("Unexpected duplicate send");
  const { effect } = command;
  const proof = await call("apply", effect);
  await call("observe", { ...effect, ...proof });
}

async function recover() {
  const tickets = await call("sweep");
  for (const ticket of tickets) {
    const proof = await call("lookup", ticket);
    if (!proof) continue;
    await call("observe", { ...ticket, ...proof });
    if (proof.verdict === "absent") await deliver(ticket.sequence);
  }
}

if (process.argv[2] === "initial") await deliver();
else await recover();
process.disconnect();
