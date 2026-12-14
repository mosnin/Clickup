import { describe, expect, it } from "vitest";
import { groupProjects } from "@/app/dashboard/projects/projects-view";

type Row = Parameters<typeof groupProjects>[0][number];
type Space = NonNullable<Parameters<typeof groupProjects>[2]>[number];

const row = (projectId: string, spaceId: string, spaceName: string): Row =>
  ({
    projectId,
    spaceId,
    name: projectId,
    place: `Northwind · ${spaceName}`,
    workspaceName: "Northwind",
    spaceName,
  }) as unknown as Row;
const space = (spaceId: string, spaceName: string): Space =>
  ({ spaceId, spaceName, workspaceName: "Northwind", place: `Northwind · ${spaceName}` }) as Space;

describe("projects grouped by space", () => {
  it("opens each space from its heading", () => {
    const groups = groupProjects([row("p1", "s1", "HQ")], "space");
    expect(groups).toEqual([
      expect.objectContaining({ label: "Northwind · HQ", href: "/dashboard/s/s1" }),
    ]);
  });

  it("keeps spaces with no project reachable, once each", () => {
    const groups = groupProjects([row("p1", "s1", "HQ")], "space", [
      space("s1", "HQ"),
      space("s2", "Design"),
    ]);
    expect(groups.map((g) => [g.href, g.rows.length])).toEqual([
      ["/dashboard/s/s2", 0],
      ["/dashboard/s/s1", 1],
    ]);
  });

  it("keys two same-named spaces apart", () => {
    const groups = groupProjects(
      [row("p1", "s1", "HQ"), row("p2", "s9", "HQ")],
      "space",
    );
    expect(groups).toHaveLength(2);
  });

  it("leaves workspace headings as plain text", () => {
    const groups = groupProjects([row("p1", "s1", "HQ")], "workspace", [space("s2", "Design")]);
    expect(groups).toEqual([expect.objectContaining({ label: "Northwind", href: undefined })]);
  });
});
