import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { twoFactor } from "better-auth/plugins";
import { sameSecret } from "../core/crypto";
import type { Env } from "./env";
import { countUsers, schema, type Database } from "./store";

export const SETUP_CODE_HEADER = "x-setup-code";

export const DEV_ORIGINS = ["http://localhost:8795", "http://localhost:5195"];

export function trustedOrigins(env: Env): string[] {
  const also = (env.ALSO_ORIGINS ?? "")
    .split(",")
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  return [...new Set([...(env.APP_URL ? [env.APP_URL] : []), ...also, ...DEV_ORIGINS])];
}

/**
 * Single-owner login. Sign-up works exactly once, while there are no users
 * (first-run setup). After that it is closed for good.
 */
export function createAuth(env: Env, db: Database) {
  return betterAuth({
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.APP_URL ?? "http://localhost:8795",
    basePath: "/api/auth",
    trustedOrigins: trustedOrigins(env),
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
