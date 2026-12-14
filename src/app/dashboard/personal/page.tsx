"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useQuery } from "convex/react";
import { api } from "@convex/_generated/api";

// The personal space is a space like any other, so it opens on the space
// page. This route stays for old links and opens it there.
export default function PersonalPage() {
  const tree = useQuery(api.sidebar.tree, {});
  const router = useRouter();
  const target = tree?.personal
    ? `/dashboard/s/${tree.personal._id}`
    : tree === null
      ? "/dashboard"
      : null;
  useEffect(() => {
    if (target) router.replace(target);
  }, [router, target]);
  return <Skeleton />;
}

// The space page's own loading shape, so the hop never shows a blank card.
function Skeleton() {
  return (
    <div className="space-y-4" aria-busy="true">
      <div className="h-8 w-1/3 animate-pulse rounded-full bg-muted" />
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {[0, 1, 2].map((i) => (
          <div key={i} className="h-24 animate-pulse rounded-2xl bg-muted/40" />
        ))}
      </div>
    </div>
  );
}
