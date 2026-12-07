// Which hosted login this deployment uses. NEXT_PUBLIC_ so the choice is
// inlined at build time on both server and client: one deployment, one
// provider, and the branch never flips between renders.
export type AuthProviderName = "clerk" | "admetos";

export const AUTH_PROVIDER: AuthProviderName =
  process.env.NEXT_PUBLIC_AUTH_PROVIDER === "admetos" ? "admetos" : "clerk";

export const ADMETOS_LOGIN_PATH = "/api/auth/admetos/login";
export const ADMETOS_LOGOUT_PATH = "/api/auth/admetos/logout";
export const ADMETOS_TOKEN_PATH = "/api/auth/admetos/token";
