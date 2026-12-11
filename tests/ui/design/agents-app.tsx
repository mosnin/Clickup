import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ToastProvider } from "@/components/toast";
import { AppearanceProvider } from "@/components/appearance/appearance-provider";
import { ActorGlyph } from "@/components/appearance/actor-glyph";
import { AgentMark } from "@/components/agent-orb/agent-mark";
import { AgentColorPicker } from "@/components/agent-orb/agent-face";

// Agent faces, at the sizes that ship: list rows (painted, no canvas), the
// agent page's face (live shader), every state's expression, and the colour
// picker. Colour is identity; state is only ever the expression.

const AGENTS = [
  { id: "agent_maya", name: "Maya" },
  { id: "agent_otto", name: "Otto" },
  { id: "agent_rhea", name: "Rhea" },
  { id: "agent_juno", name: "Juno" },
];

function App() {
  const [color, setColor] = useState<string | null>(null);
  return (
    <AppearanceProvider>
      <h1>Agent faces</h1>
      <h2>Rows</h2>
      <div className="cell">
        {AGENTS.map((a, i) => (
          <div key={a.id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "6px 0" }}>
            <ActorGlyph name={a.name} seed={a.id} isAgent size="sm" state={i === 1 ? "working" : i === 3 ? "paused" : "idle"} />
            <span style={{ fontSize: 14 }}>{a.name}</span>
            <ActorGlyph name="Ada Lovelace" seed={`user_${i}`} size="sm" />
            <span style={{ fontSize: 14, opacity: 0.6 }}>Ada Lovelace</span>
          </div>
        ))}
      </div>
      <h2>States</h2>
      <div className="row">
        {(["idle", "thinking", "streaming", "done", "error", "paused"] as const).map((s) => (
          <div key={s} className="cell" style={{ display: "grid", justifyItems: "center", gap: 8 }}>
            <AgentMark id="agent_maya" px={64} state={s} color={color} />
            <span className="cap">{s}</span>
          </div>
        ))}
      </div>
      <h2>Colour</h2>
      <div className="cell" style={{ maxWidth: 360 }}>
        <AgentColorPicker seed="agent_maya" value={color} onChange={setColor} />
      </div>
    </AppearanceProvider>
  );
}

// ToastProvider outside AppearanceProvider: the appearance provider reaches
// for a toast when a save is refused.
createRoot(document.getElementById("root")!).render(
  <ToastProvider>
    <App />
  </ToastProvider>,
);
