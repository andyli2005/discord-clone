import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { db } from "../db/index.js";
import { userPresence } from "../db/schema/profiles.js";
import { username } from "better-auth/plugins";
import { genericOAuth } from "better-auth/plugins/generic-oauth";


export const auth = betterAuth({
  trustedOrigins: [
    process.env.BETTER_AUTH_URL as string,
    "http://130.245.136.250",
    "https://130.245.136.250",
    "http://jada.cse356.compas.cs.stonybrook.edu",
    "http://localhost:8080",
    "http://localhost",
  ],
  secret: process.env.BETTER_AUTH_SECRET as string,
  baseURL: process.env.BETTER_AUTH_URL as string,
  database: drizzleAdapter(db, {
    provider: "pg",
  }),

  emailAndPassword: {
    enabled: true,
    minPasswordLength: 1,
    password: {
      hash: async (password) => password,
      verify: async ({ hash, password }) => hash === password,
    },
  },

  plugins: [
    username({
      minUsernameLength: 1,
      maxUsernameLength: 32,
      usernameValidator: (u) => /^[a-zA-Z0-9_.\-]+$/.test(u),
    }),
    genericOAuth({
      config: [
        {
          providerId: "course-oidc",
          discoveryUrl: process.env.OIDC_DISCOVERY_URL as string,
          clientId: process.env.OIDC_CLIENT_ID as string,
          clientSecret: process.env.OIDC_CLIENT_SECRET as string,
          scopes: ["openid", "profile", "email"],
        },
      ],
    }),
  ],

  socialProviders: {
    github: {
      clientId: process.env.GITHUB_CLIENT_ID as string,
      clientSecret: process.env.GITHUB_CLIENT_SECRET as string,
    },
    google: {
      clientId: process.env.GOOGLE_CLIENT_ID as string,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET as string,
    },
  },

  databaseHooks: {
    user: {
      create: {
        before: async (userData, context) => {
          // OAuth callbacks hit /callback/* paths.
          // Email sign-ups use /sign-up/email.
          const path = (context as any)?.path as string | undefined;
          if (path?.includes('/callback/')) {
            // OAuth user — clear any auto-generated username (the username plugin may have
            // set one with a numeric suffix if the name conflicts). The user can set their
            // username later via PATCH /api/profile.
            return { data: { ...userData, username: null, displayUsername: null } };
          }
          // Email sign-up: auto-assign username from name if not provided.
          if (!userData.username) {
            const username = userData.name || userData.email?.split('@')[0];
            if (username) {
              return { data: { ...userData, username } };
            }
          }
          return { data: userData };
        },
        after: async (user) => {
          try {
            await db.insert(userPresence)
              .values({ userId: user.id })
              .onConflictDoNothing();
          } catch (err: any) {
            process.stdout.write(
              `[presence:create-on-signup:error] userId=${user.id} err=${String(err?.message ?? err).slice(0, 200)}\n`,
            );
          }
        },
      },
    },
  },

  account: {
    accountLinking: {
      enabled: false,
    },
  },

  rateLimit: {
    window: 10,
    max: 1000,
    customRules: {
      "/sign-in/*": { window: 10, max: 1000 },
      "/sign-up/*": { window: 10, max: 1000 },
    },
  },

  session: {
    expiresIn: 60 * 60 * 24,       // 1 day
    updateAge: 60 * 60 * 12,       // refresh if >12h old
    cookieCache: {
      enabled: true,
      maxAge: 3600,
    },
  },
});
