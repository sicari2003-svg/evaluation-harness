# evalh base image for Pi: Pi (pinned) plus the evalh ACP adapter, nothing else.
# A local <home>/agents/pi/Dockerfile can build on this (FROM ${BASE}) to match a
# production setup: system prompt, AGENTS.md, extensions, tools like python3.
#
# Never put credentials in an image. Each run mounts a copy of the eval login.
FROM node:24-bookworm-slim

# Pinned, so an upstream release can't silently change results. Keep profile.json in step.
ARG PI_VERSION=1.5.0

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# --ignore-scripts is the install method Pi's README recommends.
RUN npm install -g --ignore-scripts "@earendil-works/pi-coding-agent@${PI_VERSION}"

WORKDIR /opt/evalh/pi-acp
COPY adapter/package.json adapter/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY adapter/adapter.ts ./

# /workspace: the agent's files. /sessions: Pi's session files (the transcript).
# Both are mounted from the run folder. Pi's config folder is created here, owned by
# node, so mounting the login file into it doesn't make Docker create it as root.
RUN mkdir -p /workspace /sessions /home/node/.pi/agent \
    && chown -R node:node /workspace /sessions /home/node/.pi
USER node
WORKDIR /workspace
ENV PI_SESSION_DIR=/sessions
