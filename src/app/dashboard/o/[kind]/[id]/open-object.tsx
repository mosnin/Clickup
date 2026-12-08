"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useQuery } from "convex/react";
import { api } from "@convex/_generated/api";
import { EmptyState } from "@/components/dashboard/empty-state";

export function OpenObject({ kind, id }: { kind: string; id: string }) {
  const router = useRouter();
  const href = useQuery(api.objects.locate, { kind, id });

  useEffect(() => {
    if (href) router.replace(href);
  }, [href, router]);

  if (href === null) {
    return (
      <EmptyState
        title="Not found"
        message="It may have been deleted, or you may not have access to it."
      />
    );
  }
  return null;
}
