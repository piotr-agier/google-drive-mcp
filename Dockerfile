# check=skip=SecretsUsedInArgOrEnv
# The check above flags the two ENV lines below by name ("CREDENTIALS",
# "TOKEN"). They hold file paths, not secrets, and this file has no ARG.

# Build stage: compile the TypeScript sources inside the image, so the result
# never depends on a dist/ directory built on the host.
FROM node:22-slim AS build

WORKDIR /app

# --ignore-scripts skips the "prepare" hook, which would run the build before
# the sources are copied in.
COPY package*.json ./
RUN npm ci --ignore-scripts

COPY tsconfig.json ./
COPY scripts ./scripts
COPY src ./src

RUN npm run build

# Runtime stage: production dependencies and the built bundle only.
FROM node:22-slim AS runtime

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts \
    && npm cache clean --force

# The application files stay owned by root: the runtime user needs to write
# only to /config.
COPY --from=build /app/dist ./dist

RUN mkdir -p /config \
    && chown node:node /config

ENV NODE_ENV=production
ENV GOOGLE_DRIVE_OAUTH_CREDENTIALS=/config/gcp-oauth.keys.json
ENV GOOGLE_DRIVE_MCP_TOKEN_PATH=/config/tokens.json

# Run as non-root user
USER node

# Default port of the optional HTTP transport; stdio needs no port.
EXPOSE 3100

ENTRYPOINT ["node", "dist/index.js"]
