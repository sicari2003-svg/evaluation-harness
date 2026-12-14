# evalh base image for Pi: Pi (pinned) plus the evalh ACP adapter, nothing else.
# A local <home>/agents/pi/Dockerfile can build on this (FROM ${BASE}) to match a
# production setup: system prompt, AGENTS.md, extensions, tools like python3.
#
# Never put credentials in an image. evalh writes logins into each run's home copy.
FROM node:24-bookworm-slim

# Pinned, so an upstream release can't silently change results. Keep profile.json in step.
ARG PI_VERSION=1.8.0

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# --ignore-scripts is the install method Pi's README recommends.
RUN npm install -g --ignore-scripts "@earendil-works/pi-coding-agent@${PI_VERSION}"

WORKDIR /opt/evalh/pi-acp
COPY adapter/package.json adapter/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY adapter/adapter.ts ./

# /workspace: the agent's files. /home/node/.pi/agent: Pi's home (settings, logins, sessions).
# evalh mounts the run's workspace and home copy over them.
RUN mkdir -p /workspace /home/node/.pi/agent \
    && chown -R node:node /workspace /home/node/.pi
USER node
WORKDIR /workspace
