import type { Metadata } from "next";
import { getServerFirstName, getServerUserId } from "@/lib/identity-server";
import { redirect } from "next/navigation";
import { RequireBackend } from "@/components/require-backend";
import { OnboardingFlow } from "./onboarding-flow";

export const metadata: Metadata = { title: "Welcome" };

export default async function OnboardingPage() {
  const userId = await getServerUserId();
  if (!userId) redirect("/sign-in");

  const firstName = (await getServerFirstName()) ?? "there";

  return (
    <RequireBackend>
      <OnboardingFlow firstName={firstName} />
    </RequireBackend>
  );
}
