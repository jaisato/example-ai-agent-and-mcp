# --- Build stage -------------------------------------------------------------
FROM node:22-alpine AS build
WORKDIR /app

# Install all deps (incl. dev) to compile TypeScript. --ignore-scripts: nothing
# here needs an install hook to build, and skipping them keeps a compromised
# transitive package from running code at image build time.
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
# Compile, then drop the dev dependencies so only the runtime set is copied on.
RUN npm run build && npm prune --omit=dev --ignore-scripts

# --- Runtime stage -----------------------------------------------------------
FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    A2A_PORT=4000 \
    MCP_KB_PATH=/app/data/kb.json

COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./

# The knowledge base is the one thing the agent writes; the unprivileged user
# needs somewhere writable for it. Mount a volume here to keep notes across runs.
RUN mkdir -p /app/data && chown node:node /app/data
VOLUME ["/app/data"]

USER node

# A2A HTTP port (override with A2A_PORT).
EXPOSE 4000

# Readiness, not just liveness: the compiled MCP child must be connected too.
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${A2A_PORT}/readyz" >/dev/null || exit 1

# Run with `docker run --init ...`: the agent spawns the MCP server as a child
# process, and PID 1 has to reap it and forward signals for a clean shutdown.
# Runs the agent, which spawns the compiled MCP server as a child process.
CMD ["node", "dist/agent/index.js"]
