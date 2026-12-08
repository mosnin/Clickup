// Renamed tools, kept reachable under their old names.
//
// Folders became Projects — the same layer with the meaning it always should
// have had. An agent mid-run holds a tool list from before the rename, and
// having its next call fail with "unknown tool" is a worse outcome than
// answering it. These delegate to the canonical implementation and are hidden
// from tools/list, so new agents only ever learn the current name.
//
// The MCP route rewrites a call to one of these before the handler sees it.
// They are still declared in the Admetos manifest, with their target's
// effect: the gateway sees the old name and treats an undeclared tool as
// destructive (tests/admetos-tool-policy.test.ts).
export const DEPRECATED_TOOL_ALIASES: Readonly<Record<string, string>> = {
  create_folder: "create_project",
  rename_folder: "rename_project",
  delete_folder: "delete_project",
  reorder_folders: "reorder_projects",
};
