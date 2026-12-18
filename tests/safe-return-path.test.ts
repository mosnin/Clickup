import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { safeReturnTo } from "../src/lib/admetos/oidc";
import { GET as signedIn } from "../src/app/api/auth/signed-in/route";

// After sign-in the app sends the person on to the path they started from.
// Only a path on this origin may come back out: browsers read a backslash as
// a slash and drop tabs and newlines inside a URL, so "/\evil.example" and
// "/<tab>/evil.example" are both "//evil.example", another host.

const ORIGIN = "https://www.operate.test";
const HOSTILE = [
  "//evil.example",
  "/\\evil.example",
  "/a/..//evil.example",
  "/./../..//evil.example/dashboard",
  "/\\/evil.example",
  "/\t/evil.example",
  "/\n/evil.example",
  "/\r\n/evil.example",
  "\\\\evil.example",
  "https://evil.example/dashboard",
  "javascript:alert(1)",
  "dashboard",
  "",
];

describe("safeReturnTo", () => {
  it.each(HOSTILE)("refuses %j", (value) => {
    expect(safeReturnTo(value, "/dashboard")).toBe("/dashboard");
  });

  it.each(["/dashboard", "/dashboard/l/abc?view=board#top", "/invite/tok"])(
    "keeps %j",
    (value) => {
      expect(safeReturnTo(value, "/dashboard")).toBe(value);
    },
  );
});

describe("/api/auth/signed-in", () => {
  it.each(HOSTILE.filter(Boolean))("stays on this origin for next=%j", (next) => {
    const url = new URL("/api/auth/signed-in", ORIGIN);
    url.searchParams.set("next", next);
    const res = signedIn(new NextRequest(url));
    const location = new URL(res.headers.get("location")!);
    expect(location.origin).toBe(ORIGIN);
    expect(location.pathname).toBe("/dashboard");
  });

  it("continues to a path on this origin", () => {
    const url = new URL("/api/auth/signed-in", ORIGIN);
    url.searchParams.set("next", "/dashboard/inbox");
    const res = signedIn(new NextRequest(url));
    expect(res.headers.get("location")).toBe(`${ORIGIN}/dashboard/inbox`);
  });
});
