// Disposable receiver. The observer signals only after SQLite has committed
// and closed. The parent decides whether to allow settlement or kill it.
import { DatabaseSync } from "node:sqlite";

export function receiver(path, ticket, verdict) {
  const db = new DatabaseSync(path, { readOnly: !verdict });
  try {
    const { actionKey, sequence, requestDigest } = ticket;
    let changes = 0;
    if (verdict) {
      db.exec(`CREATE TABLE IF NOT EXISTS outcomes (
        action TEXT, sequence INTEGER, digest TEXT, verdict TEXT,
        PRIMARY KEY (action, sequence))`);
      changes = db
        .prepare("INSERT OR IGNORE INTO outcomes VALUES (?,?,?,?)")
        .run(actionKey, sequence, requestDigest, verdict).changes;
    }
    const row = db
      .prepare(
        "SELECT digest, verdict FROM outcomes WHERE action=? AND sequence=?",
      )
      .get(actionKey, sequence);
    if (!row || row.digest !== requestDigest)
      throw Error("Missing or mismatched receiver evidence");
    const writes = db
      .prepare("SELECT COUNT(*) AS n FROM outcomes WHERE verdict='confirmed'")
      .get().n;
    return { changes, writes, verdict: row.verdict };
  } finally {
    db.close();
  }
}

if (process.argv[2] === "--observer" && process.send) {
  process.on("message", ({ path, ticket, readOnly }) => {
    process.send(receiver(path, ticket, readOnly ? undefined : "absent"));
  });
}
