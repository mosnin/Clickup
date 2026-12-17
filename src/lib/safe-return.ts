// Where to send someone after sign-in: a path on this origin, or the fallback.
//
// Checked by parsing, not by prefix: browsers read a backslash as a slash and
// drop tabs and newlines inside a URL, so "/\evil.example" and
// "/<tab>/evil.example" both become "//evil.example", another host. Anything
// with a control character or a backslash is refused outright, and what is
// left must resolve to the same origin it started from. The normalized path
// is what is returned, so it must not start with "//" either: "/a/..//evil"
// normalizes to "//evil", which the next reader parses as another host.

const BASE = "https://return.invalid";

export function safeReturnTo(value: string | null, fallback: string): string {
  if (!value || !value.startsWith("/")) return fallback;
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return fallback;
  let url: URL;
  try {
    url = new URL(value, BASE);
  } catch {
    return fallback;
  }
  if (url.origin !== BASE || url.pathname.startsWith("//")) return fallback;
  return `${url.pathname}${url.search}${url.hash}`;
}
