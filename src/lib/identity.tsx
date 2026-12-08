"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { UserButton, useUser } from "@clerk/nextjs";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  ADMETOS_LOGOUT_PATH,
  ADMETOS_TOKEN_PATH,
  AUTH_PROVIDER,
} from "@/lib/auth-provider";

// The one place the client knows which hosted login is in use. Components ask
// `useIdentity()` who is signed in and render `<AccountButton />` for the
// account menu; neither branches on the provider, so switching from Clerk to
// Admetos is an environment variable, not a second code path.

export type IdentityUser = {
  /** The subject Convex sees as `identity.subject` (stored as `clerkId`). */
  id: string;
  firstName: string | null;
  fullName: string | null;
  username: string | null;
  email: string | null;
  imageUrl: string | null;
};

export type Identity = {
  isLoaded: boolean;
  isSignedIn: boolean;
  user: IdentityUser | null;
};

// ── Clerk ────────────────────────────────────────────────────────────────

function useClerkIdentity(): Identity {
  const { isLoaded, isSignedIn, user } = useUser();
  const mapped = useMemo<IdentityUser | null>(
    () =>
      user
        ? {
            id: user.id,
            firstName: user.firstName,
            fullName: user.fullName,
            username: user.username,
            email: user.primaryEmailAddress?.emailAddress ?? null,
            imageUrl: user.imageUrl,
          }
        : null,
    [user],
  );
  return { isLoaded, isSignedIn: Boolean(isSignedIn), user: mapped };
}

// ── Admetos ──────────────────────────────────────────────────────────────

type TokenUser = {
  id: string;
  name: string | null;
  givenName: string | null;
  email: string | null;
  picture: string | null;
};

type AdmetosState = {
  isLoading: boolean;
  user: TokenUser | null;
  fetchAccessToken: (args: {
    forceRefreshToken: boolean;
  }) => Promise<string | null>;
};

const AdmetosContext = createContext<AdmetosState | null>(null);

/**
 * Holds the Admetos sign-in state for the client. The session itself is an
 * httpOnly cookie the browser can't read; the token route is the only window
 * onto it, and it answers with a fresh ID token plus the profile claims.
 */
export function AdmetosSessionProvider({ children }: { children: ReactNode }) {
  const [isLoading, setIsLoading] = useState(true);
  const [user, setUser] = useState<TokenUser | null>(null);
  const inflight = useRef<Promise<string | null> | null>(null);

  const fetchAccessToken = useCallback(
    async ({ forceRefreshToken }: { forceRefreshToken: boolean }) => {
      // One request at a time: Convex and the bootstrap below may ask at once.
      if (inflight.current && !forceRefreshToken) return inflight.current;
      const run = (async () => {
        try {
          const res = await fetch(
            forceRefreshToken
              ? `${ADMETOS_TOKEN_PATH}?refresh=1`
              : ADMETOS_TOKEN_PATH,
            { cache: "no-store", credentials: "same-origin" },
          );
          if (res.status === 401) {
            setUser(null);
            return null;
          }
          if (!res.ok) return null;
          const body = (await res.json()) as {
            idToken: string;
            user: TokenUser;
          };
          setUser((prev) => (prev?.id === body.user.id ? prev : body.user));
          return body.idToken;
        } catch {
          return null;
        } finally {
          setIsLoading(false);
          inflight.current = null;
        }
      })();
      inflight.current = run;
      return run;
    },
    [],
  );

  useEffect(() => {
    void fetchAccessToken({ forceRefreshToken: false });
  }, [fetchAccessToken]);

  const value = useMemo(
    () => ({ isLoading, user, fetchAccessToken }),
    [isLoading, user, fetchAccessToken],
  );
  return (
    <AdmetosContext.Provider value={value}>{children}</AdmetosContext.Provider>
  );
}

function useAdmetosState(): AdmetosState {
  const state = useContext(AdmetosContext);
  if (!state) {
    throw new Error("useAdmetosAuth needs <AdmetosSessionProvider>");
  }
  return state;
}

/** The `useAuth` shape ConvexProviderWithAuth expects. */
export function useAdmetosAuth() {
  const { isLoading, user, fetchAccessToken } = useAdmetosState();
  return useMemo(
    () => ({ isLoading, isAuthenticated: user !== null, fetchAccessToken }),
    [isLoading, user, fetchAccessToken],
  );
}

function useAdmetosIdentity(): Identity {
  const { isLoading, user } = useAdmetosState();
  const mapped = useMemo<IdentityUser | null>(
    () =>
      user
        ? {
            id: user.id,
            firstName: user.givenName ?? user.name?.split(/\s+/)[0] ?? null,
            fullName: user.name,
            username: null,
            email: user.email,
            imageUrl: user.picture,
          }
        : null,
    [user],
  );
  return { isLoaded: !isLoading, isSignedIn: mapped !== null, user: mapped };
}

// ── The facade ───────────────────────────────────────────────────────────

/** Who is signed in, whichever provider this deployment uses. */
export const useIdentity: () => Identity =
  AUTH_PROVIDER === "admetos" ? useAdmetosIdentity : useClerkIdentity;

function AdmetosAccountButton() {
  const { user } = useAdmetosIdentity();
  const label = user?.fullName ?? user?.email ?? "Account";
  const initial = label.trim().charAt(0).toUpperCase() || "?";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label="Account"
        className="rounded-full focus-visible:outline-2 focus-visible:outline-offset-2"
      >
        <Avatar size="sm" className="size-7">
          {user?.imageUrl ? <AvatarImage src={user.imageUrl} alt="" /> : null}
          <AvatarFallback>{initial}</AvatarFallback>
        </Avatar>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-48">
        {user?.email ? (
          <div className="truncate px-2 py-1.5 text-xs text-muted-foreground">
            {user.email}
          </div>
        ) : null}
        <DropdownMenuItem asChild>
          {/* A plain navigation: the route clears the cookie and continues to
              the issuer's end-session endpoint. */}
          <a href={ADMETOS_LOGOUT_PATH}>Sign out</a>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ClerkAccountButton() {
  return <UserButton afterSignOutUrl="/" />;
}

/** The avatar that opens the account menu (and signs out). */
export const AccountButton: () => ReactNode =
  AUTH_PROVIDER === "admetos" ? AdmetosAccountButton : ClerkAccountButton;
