import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { twoFactor } from "better-auth/plugins";
import { sameSecret } from "../core/crypto";
import type { Env } from "./env";
import { countUsers, schema, type Database } from "./store";

export const SETUP_CODE_HEADER = "x-setup-code";

export const DEV_ORIGINS = ["http://localhost:8795", "http://localhost:5195"];

/** APP_URL without a trailing slash, or null when it is not set. */
export function appUrl(env: Env): string | null {
  const url = env.APP_URL?.trim().replace(/\/+$/, "");
  return url ? url : null;
}

/**
 * Origins allowed to sign in and to make cookie-authenticated writes. Without APP_URL (a fresh
 * install from the Deploy button, which cannot know its own address in advance) the app trusts the
 * address it is being reached at: that is a same-origin request, so cross-site posts are still refused.
 */
export function trustedOrigins(env: Env, requestUrl?: string): string[] {
  const also = (env.ALSO_ORIGINS ?? "")
    .split(",")
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  const app = appUrl(env);
  const own = !app && requestUrl ? [new URL(requestUrl).origin] : [];
  return [...new Set([...(app ? [app] : []), ...own, ...also, ...DEV_ORIGINS])];
}

/**
 * Single-owner login. Sign-up works exactly once, while there are no users
 * (first-run setup). After that it is closed for good.
 */
export function createAuth(env: Env, db: Database, requestUrl?: string) {
  return betterAuth({
    secret: env.BETTER_AUTH_SECRET,
    baseURL: appUrl(env) ?? (requestUrl ? new URL(requestUrl).origin : "http://localhost:8795"),
    basePath: "/api/auth",
    trustedOrigins: trustedOrigins(env, requestUrl),
    database: drizzleAdapter(db, {
      provider: "sqlite",
      schema: {
        user: schema.user,
        session: schema.session,
        account: schema.account,
        verification: schema.verification,
        twoFactor: schema.twoFactor,
      },
    }),
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 12,
    },
    session: {
      expiresIn: 60 * 60 * 24 * 14,
      updateAge: 60 * 60 * 24,
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== "/sign-up/email") return;
        if ((await countUsers(db)) > 0) {
          throw new APIError("FORBIDDEN", { message: "Sign-up is closed. This app has one owner." });
        }
        // On a public deploy, whoever reaches the setup page first would own the app.
        // With SETUP_CODE set, only someone holding the code can create the owner.
        if (env.SETUP_CODE) {
          const given = ctx.headers?.get(SETUP_CODE_HEADER) ?? "";
          if (!given || !(await sameSecret(given.trim(), env.SETUP_CODE))) {
            throw new APIError("FORBIDDEN", { message: "The setup code is missing or wrong." });
          }
        }
      }),
    },
    plugins: [twoFactor()],
  });
}
