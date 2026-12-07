"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useConvexAuth, useMutation, useQuery } from "convex/react";
import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { Button } from "@/components/ui/button";
import { errorMessage } from "@/lib/errors";
import {
  canonicalCodeChallengeMethod,
  foldSearchAll,
  oauthQueryValue,
} from "@/lib/oauth-slash";

function returnHost(redirectUri: string) {
  try {
    return new URL(redirectUri).hostname;
  } catch {
    return null;
  }
}

function randomCode() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `opc_${Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")}`;
}

export function OAuthAuthorize({
  resource,
  issuer,
}: {
  resource: string;
  issuer: string;
}) {
  const searchParams = useSearchParams();
  const q = (name: string) => foldSearchAll(searchParams, name) || null;
  const clientId = oauthQueryValue(q, "client_id");
  const redirectUri = oauthQueryValue(q, "redirect_uri");
  const responseTypeRaw = oauthQueryValue(q, "response_type");
  const responseType =
    responseTypeRaw === "" ||
    responseTypeRaw === "code" ||
    responseTypeRaw === "authorization_code"
      ? "code"
      : responseTypeRaw;
  const scope =
    oauthQueryValue(q, "scope") || "openid email operate:read operate:write";
  const state = searchParams.get("state") ?? "";
  const codeChallenge = oauthQueryValue(q, "code_challenge");
  const codeChallengeMethodRaw = oauthQueryValue(q, "code_challenge_method");
  const codeChallengeMethod = canonicalCodeChallengeMethod(
    codeChallengeMethodRaw,
  );
  const { isAuthenticated, isLoading: authLoading } = useConvexAuth();
  // PKCE is required, and S256 is the only method. OAuth 2.1 §7.5.2 treats a
  // missing code_challenge_method as `plain`, so an absent one has to fail
  // here for the same reason an explicit `plain` does: downgrading to a
  // challenge that is its own verifier gives an attacker who intercepts the
  // authorization code everything needed to redeem it.
  const validShape =
    responseType === "code" &&
    codeChallengeMethod === "S256" &&
    Boolean(clientId && redirectUri && codeChallenge && resource);
  const requestArgs = useMemo(
    () =>
      validShape && isAuthenticated
        ? {
            clientId,
            redirectUri,
            scope,
            resource,
            codeChallenge,
            codeChallengeMethod,
          }
        : "skip" as const,
    [
      clientId,
      codeChallenge,
      codeChallengeMethod,
      redirectUri,
      scope,
      resource,
      validShape,
      isAuthenticated,
    ],
  );
  const request = useQuery(api.oauth.authorizationRequest, requestArgs);
  const approve = useMutation(api.oauth.approveAuthorization);
  const [agentId, setAgentId] = useState<Id<"agents"> | "">("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const destination = returnHost(redirectUri);

  const finish = (approved: boolean) => {
    const target = new URL(redirectUri);
    if (approved) {
      target.searchParams.set("code", randomCode());
    } else {
      target.searchParams.set("error", "access_denied");
      target.searchParams.set(
        "error_description",
        "The user declined the Operate connection",
      );
    }
    // Echoed byte for byte, on both answers. `state` is the client's CSRF
    // token and it can only do that job if it comes back unchanged.
    if (state) target.searchParams.set("state", state);
    // RFC 9207: naming the issuer that answered is what stops a client with
    // several connections from carrying this code to a different server's
    // token endpoint.
    if (issuer) target.searchParams.set("iss", issuer);
    return target;
  };

  const connect = async () => {
    if (!agentId) {
      setError("Choose the Operate agent whose permissions this connection should use.");
      return;
    }
    setBusy(true);
    setError(null);
    const target = finish(true);
    const code = target.searchParams.get("code")!;
    try {
      await approve({
        clientId,
        redirectUri,
        scope,
        resource,
        codeChallenge,
        codeChallengeMethod,
        code,
        agentId,
      });
      window.location.assign(target.toString());
    } catch (cause) {
      setError(errorMessage(cause, "Could not authorize this connection"));
      setBusy(false);
    }
  };

  if (!validShape) {
    return (
      <OAuthShell>
        <h1 className="text-xl font-semibold">Invalid connection request</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          The client did not send a complete OAuth authorization-code request.
        </p>
      </OAuthShell>
    );
  }
  if (authLoading || !isAuthenticated || request === undefined) {
    return (
      <OAuthShell>
        <p className="text-sm text-muted-foreground">
          Verifying the connection…
        </p>
      </OAuthShell>
    );
  }
  return (
    <OAuthShell>
      <p className="text-xs font-semibold uppercase tracking-[0.18em] text-brand-600 dark:text-brand-500">
        Secure connection
      </p>
      <h1 className="mt-2 text-2xl font-semibold tracking-tight">
        Connect {request.clientName} to Operate
      </h1>
      <p className="mt-2 text-sm leading-6 text-muted-foreground">
        Choose an agent identity. The connection inherits that agent&apos;s
        workspace, list restrictions, role, budgets, and approval gates.
      </p>
      {destination && (
        <p className="mt-3 text-sm leading-6 text-muted-foreground">
          After you connect, you&apos;ll return to{" "}
          <span className="font-medium text-foreground wrap-anywhere">
            {destination}
          </span>
          .
        </p>
      )}
      {request.agents.length > 0 ? (
        <>
          <label className="mt-6 block text-sm font-medium" htmlFor="oauth-agent">
            Agent identity
          </label>
          <select
            id="oauth-agent"
            value={agentId}
            onChange={(event) =>
              setAgentId(event.target.value as Id<"agents"> | "")
            }
            className="mt-2 h-11 w-full rounded-xl bg-background px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <option value="">Choose an agent…</option>
            {request.agents.map((agent) => (
              <option key={agent.agentId} value={agent.agentId}>
                {agent.name} · {agent.scopeName}
                {agent.role === "readonly" ? " · read only" : ""}
              </option>
            ))}
          </select>
          <div className="mt-5 rounded-xl bg-muted/40 p-3">
            <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              Requested access
            </p>
            <ul className="mt-2 space-y-1 text-sm">
              {request.scopes.includes("operate:read") && (
                <li>Read space, list, task, roadmap, document, and agent data.</li>
              )}
              {request.scopes.includes("operate:write") && (
                <li>Create and update work using the chosen agent&apos;s guardrails.</li>
              )}
              {request.scopes.includes("email") && (
                <li>
                  Share your verified primary email so ChatGPT can enforce
                  Enterprise workspace-domain restrictions.
                </li>
              )}
            </ul>
          </div>
          {error && (
            <p
              role="alert"
              className="mt-4 rounded-xl bg-pastel-red px-3 py-2 text-sm text-neutral-900"
            >
              {error}
            </p>
          )}
          <div className="mt-6 flex gap-3">
            <Button
              className="flex-1"
              onClick={connect}
              disabled={busy || !agentId}
            >
              {busy ? "Connecting…" : "Connect"}
            </Button>
            <Button
              variant="outline"
              onClick={() => window.location.assign(finish(false).toString())}
              disabled={busy}
            >
              Cancel
            </Button>
          </div>
        </>
      ) : (
        <div className="mt-6 rounded-xl bg-pastel-yellow p-4 text-sm text-neutral-900">
          Create an active agent in Operate first, then restart this connection.
        </div>
      )}
      <p className="mt-5 text-xs leading-5 text-muted-foreground">
        Operate never shares your password or API keys with the client. You can
        pause the agent to cut off access immediately.
      </p>
    </OAuthShell>
  );
}

function OAuthShell({ children }: { children: React.ReactNode }) {
  return (
    <main className="flex min-h-dvh items-center justify-center bg-page p-5">
      <div className="w-full max-w-lg rounded-3xl bg-card p-6 shadow-xl sm:p-8">
        <Link href="/" aria-label="Operate home">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src="/brand/operate-logo-black.svg"
            alt="operate.to"
            className="h-6 w-auto dark:invert"
          />
        </Link>
        <div className="mt-8">{children}</div>
      </div>
    </main>
  );
}
