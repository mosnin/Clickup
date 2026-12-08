import { Inbox } from "@/app/dashboard/inbox/inbox-view";
import { galleryData } from "./stubs/convex-react";
import { mountInShell } from "./shell-harness";

// The Inbox inside the real shell: three groups (your turn, mentions,
// updates), some read and some not.

const now = Date.now();
const MIN = 60 * 1000;

galleryData["obligations.forCurrentUser"] = [
  { kind: "approval", id: "t1", title: "Approve the cutover plan", href: "/dashboard/l/l1", raisedBy: "Triage finished it", createdAt: now - 26 * 60 * MIN },
  { kind: "handback", id: "pe1", title: "Backfill ledger rows for 2024", href: "/dashboard/l/l1", createdAt: now - 90 * MIN },
  { kind: "question", id: "q1", title: "Which region migrates first?", href: "/dashboard/l/l1", createdAt: now - 20 * MIN },
];
galleryData["mentions.feedForCurrent"] = [
  { _id: "m1", createdAt: now - 4 * MIN, parentType: "task", body: "@[Ada Lovelace](u1) can you check the totals before Friday?", authorName: "Grace Hopper", href: "/dashboard/l/l1", contextLabel: "Reconcile the ledger" },
  { _id: "m2", createdAt: now - 3 * 60 * MIN, readAt: now, parentType: "channel", body: "Shipping the invite emails today", authorName: "Docs keeper", href: "/dashboard/chat", contextLabel: "#growth" },
];
galleryData["notificationCenter.listForCurrent"] = [
  { _id: "n1", _creationTime: 0, type: "task.assigned", title: "You were assigned Write the rollback runbook", createdAt: now - 50 * MIN, href: "/dashboard/l/l1" },
  { _id: "n2", _creationTime: 0, type: "task.completed", title: "Ship the invite emails was completed", createdAt: now - 5 * 60 * MIN, readAt: now },
];
galleryData["notificationPrefs.forCurrentUser"] = null;

mountInShell("/dashboard/inbox", <Inbox />);
