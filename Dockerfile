FROM node:25-bookworm-slim AS build
WORKDIR /opt/superagent/superagent-core
COPY package*.json ./
# The two harness plugins are devDependencies linked from sibling checkouts
# (file:../…), used only by the tests. The image needs neither: Workers
# download plugins from npm themselves. Empty stand-ins named in the lockfile
# let npm ci run from this repository alone.
RUN node -e 'const fs = require("node:fs"), path = require("node:path"); \
  for (const [key, entry] of Object.entries(require("./package-lock.json").packages)) { \
    if (!key.startsWith("../")) continue; \
    fs.mkdirSync(key, { recursive: true }); \
    fs.writeFileSync(path.join(key, "package.json"), JSON.stringify({ name: entry.name, version: entry.version })); \
  }' \
 && npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json tsconfig.web.json ./
COPY scripts/ scripts/
COPY src/ src/
COPY skills/ skills/
ARG SUPERAGENT_DEV_BUILD=0
RUN SUPERAGENT_DEV_BUILD=${SUPERAGENT_DEV_BUILD} npm run build \
 && SUPERAGENT_DEV_BUILD=${SUPERAGENT_DEV_BUILD} npm run build:worker \
 && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:25-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends bash ca-certificates curl git jq python3 ripgrep tzdata \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/superagent/superagent-core
COPY --from=build /opt/superagent/superagent-core/package.json ./
COPY --from=build /opt/superagent/superagent-core/node_modules/ node_modules/
COPY --from=build /opt/superagent/superagent-core/dist/ dist/
COPY --from=build /opt/superagent/superagent-core/skills/ skills/
COPY LICENSE NOTICE ./
RUN chmod +x /opt/superagent/superagent-core/dist/cli/index.js \
 && ln -sf /opt/superagent/superagent-core/dist/cli/index.js /usr/local/bin/superagent \
 && ln -sf /opt/superagent/superagent-core/node_modules/.bin/pi /usr/local/bin/pi \
 && mkdir -p /var/lib/superagent/workspace/uploads \
 && chown -R node:node /var/lib/superagent
ENV TZ=Asia/Shanghai SUPERAGENT_HOST=0.0.0.0 SUPERAGENT_PORT=8787 \
    SUPERAGENT_STATE_DIR=/var/lib/superagent/center \
    SUPERAGENT_WORKSPACE_DIR=/var/lib/superagent/workspace \
    PI_CODING_AGENT_DIR=/var/lib/superagent/pi \
    HOME=/var/lib/superagent/home
USER node
VOLUME ["/var/lib/superagent"]
EXPOSE 8787
CMD ["node", "dist/center/index.js"]
