import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { APP_LOCALE, formatDate } from "@/lib/dates";

// Dates shown as text use one named locale, so the server and the browser
// agree and every surface formats a date the same way.
describe("formatDate", () => {
  it("formats in the app locale, whatever the runtime default", () => {
    const ts = new Date(2025, 2, 4).getTime();
    expect(formatDate(ts, { month: "short", day: "numeric" })).toBe("Mar 4");
    expect(
      formatDate(new Date(ts), {
        year: "numeric",
        month: "short",
        day: "numeric",
      }),
    ).toBe("Mar 4, 2025");
    expect(APP_LOCALE).toBe("en-US");
  });

  it("is the only place that calls toLocaleDateString", () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (
          /\.(ts|tsx)$/.test(name) &&
          path !== join("src", "lib", "dates.ts")
        ) {
          if (readFileSync(path, "utf8").includes("toLocaleDateString"))
            offenders.push(path);
        }
      }
    };
    walk("src");
    expect(offenders).toEqual([]);
  });
});
