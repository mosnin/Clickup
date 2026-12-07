import { buttonVariants } from "@/components/ui/button";
import { ADMETOS_LOGIN_PATH } from "@/lib/auth-provider";
import { safeReturnTo } from "@/lib/admetos/oidc";
import { cn } from "@/lib/utils";

// Sign-in and sign-up are one door with Admetos: the account is created on
// the issuer's side, so both pages render this and differ only in where a
// person lands afterwards.
export async function AdmetosSignIn({
  searchParams,
  fallback,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
  fallback: string;
}) {
  const params = await searchParams;
  const redirect =
    typeof params.redirect_url === "string" ? params.redirect_url : null;
  const href = `${ADMETOS_LOGIN_PATH}?redirect_url=${encodeURIComponent(
    safeReturnTo(redirect, fallback),
  )}`;
  return (
    <div className="flex w-full max-w-sm flex-col items-stretch gap-3">
      {/* A plain anchor: this is a route handler, not a page to prefetch. */}
      <a href={href} className={cn(buttonVariants({ size: "lg" }), "w-full")}>
        Continue with Admetos
      </a>
      {params.error ? (
        <p role="alert" className="text-center text-sm text-white/70">
          Sign-in didn&apos;t complete. Try again.
        </p>
      ) : null}
    </div>
  );
}
