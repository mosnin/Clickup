import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";

// "admetos" is what an Admetos token is answered with: the annotations follow
// the manifest's declared effects (src/lib/admetos/tool-policy.ts).
export type AnnotationProfile = "openai" | "chatgpt" | "anthropic" | "admetos";

export const DIRECTORY_EXCLUDED_TOOLS = new Set([
  // Anthropic excludes financial-transaction software, while OpenAI's plugin
  // review currently supports commerce only for physical goods. Directory
  // profiles can still inspect wallet state with get_wallet; custom MCP
  // connections retain payment initiation and settlement.
  "buy_credits",
  "settle_payment",
  // Gates postdate the reviewed directory submission. They stay on custom
  // MCP connections and the Admetos profile; adding them to the directory is
  // a resubmission, made on purpose, not as a side effect of shipping them.
  "read_gate",
  "request_gate",
  "attach_evidence",
  // Processes too, for the same reason.
  "list_processes",
  "get_process",
  "create_process",
  "update_process",
  "delete_process",
  "start_process",
  "get_process_instance",
  "cancel_process_instance",
]);

type AnnotationFacts = {
  title: string;
  readOnly: boolean;
  destructive: boolean;
  openWorld: boolean;
  idempotent: boolean;
};

export function toolAvailableForProfile(
  name: string,
  profile: AnnotationProfile,
): boolean {
  return !(
    (profile === "anthropic" || profile === "chatgpt") &&
    DIRECTORY_EXCLUDED_TOOLS.has(name)
  );
}

export function toolDescriptionForProfile(
  name: string,
  description: string,
  profile: AnnotationProfile,
): string {
  if (
    (profile === "anthropic" || profile === "chatgpt") &&
    name === "get_wallet"
  ) {
    return "Read the authenticated workspace wallet and billing configuration. This profile provides billing visibility only; payment initiation and settlement are unavailable.";
  }

  return description;
}

export function toolAnnotationsForProfile(
  facts: AnnotationFacts,
  profile: AnnotationProfile,
): ToolAnnotations {
  return {
    title: facts.title,
    readOnlyHint: facts.readOnly,
    openWorldHint: facts.openWorld,
    // Anthropic's directory policy treats every mutation—including creates—as
    // destructive. OpenAI reserves the hint for overwrites, removals, and
    // irreversible actions.
    destructiveHint:
      profile === "anthropic" ? !facts.readOnly : facts.destructive,
    ...(facts.idempotent ? { idempotentHint: true } : {}),
  };
}
