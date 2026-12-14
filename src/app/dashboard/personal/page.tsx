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
  return null;
}
