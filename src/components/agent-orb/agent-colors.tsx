"use client";

import { useMemo, type ReactNode } from "react";
import { useQuery } from "convex/react";
import { api } from "@convex/_generated/api";
import { AgentColorsContext } from "./agent-mark";

// Reads every visible agent's chosen face colour once, so `AgentMark` draws
// it wherever an agent appears without each call site passing it along.
export function AgentColors({ children }: { children: ReactNode }) {
  const rows = useQuery(api.agents.orbColors, {});
  const colors = useMemo(() => {
    const map = new Map<string, string>();
    for (const row of rows ?? []) {
      map.set(row.id, row.orbColor);
      if (row.admetosAgentId) map.set(row.admetosAgentId, row.orbColor);
    }
    return map;
  }, [rows]);
  return <AgentColorsContext.Provider value={colors}>{children}</AgentColorsContext.Provider>;
}
