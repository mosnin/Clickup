/**
 * Operate's own components, registered on top of the shared core (Podium's docs/GENUI.md, "Per-product registration").
 *
 * Each carries only an id. The browser loads the record through the normal, access-checked query
 * (`tasks.card`, which runs `requireTaskAccess`) and links to the task's own page, where every change goes
 * through the cores. So an agent can point at a task; it can never describe one, or change it from a card.
 */
import { z } from "zod";
import type { DomainComponent } from "./vocabulary";

export const OPERATE_COMPONENTS: readonly DomainComponent[] = [
  {
    name: "Task",
    description: "A task in this workspace, by the id a tool result gave you. Shows its title, status and due date, and opens it. Never invent an id.",
    props: z.object({ id: z.string() }),
  },
];
