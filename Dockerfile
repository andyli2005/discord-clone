# Use official Node.js image with pnpm
FROM node:22-alpine AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable

FROM base AS deps
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile

FROM base AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN node_modules/.bin/tsc -p tsconfig.json

FROM base AS runner
WORKDIR /app
ENV NODE_ENV=production
# Pre-install pnpm so db:push during deploy doesn't trigger a corepack download
RUN corepack prepare pnpm --activate
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/public ./public
COPY --from=builder /app/drizzle ./drizzle
COPY --from=builder /app/drizzle.config.ts ./drizzle.config.ts
COPY --from=builder /app/src/db/schema ./src/db/schema
COPY --from=builder /app/tsconfig.json ./tsconfig.json
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/pnpm-lock.yaml ./pnpm-lock.yaml
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --prod
# Patch @socket.io/sticky to base64-encode IPC data (prevents binary corruption of multipart uploads)
# If upgrading @socket.io/sticky, re-apply the patch from infra/patches/sticky-index.js
COPY infra/patches/sticky-index.js ./node_modules/@socket.io/sticky/index.js

EXPOSE 8080
CMD ["node", "--max-old-space-size=4096", "--max-semi-space-size=256", "dist/index.js"]
