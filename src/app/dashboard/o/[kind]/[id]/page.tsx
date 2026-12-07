import type { Metadata } from "next";
import { OpenObject } from "./open-object";

export const metadata: Metadata = {
  title: "Opening",
  robots: { index: false, follow: false },
};

// `/dashboard/o/<kind>/<id>`: the one-id URL every other Admetos app opens an
// Operate record by (the manifest's `objects`). The record's real page needs
// more than the id, so this asks Convex where it lives, access-checked, and
// replaces itself with that page.
export default async function OpenObjectRoute({
  params,
}: {
  params: Promise<{ kind: string; id: string }>;
}) {
  const { kind, id } = await params;
  return <OpenObject kind={kind} id={id} />;
}
