# --- Build stage -------------------------------------------------------------
FROM node:20-alpine AS build
WORKDIR /app

# Install all deps (incl. dev) to compile TypeScript.
COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# Drop dev dependencies for the runtime image.
RUN npm prune --omit=dev

# --- Runtime stage -----------------------------------------------------------
FROM node:20-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./

# A2A HTTP port (override with A2A_PORT).
EXPOSE 4000

# Runs the agent, which spawns the compiled MCP server as a child process.
CMD ["node", "dist/agent/index.js"]
