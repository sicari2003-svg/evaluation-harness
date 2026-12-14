# evalh base image for Hermes: the published Hermes image at the profile's pin, nothing else.
# A local <home>/agents/hermes/Dockerfile builds on this (FROM ${BASE}). Set your user there:
#   ENV HERMES_UID=<your uid> HERMES_GID=<your gid>
# Hermes's own entrypoint is kept (its docs say not to bypass s6 /init); evalh passes `acp`.
#
# Never put credentials in an image. evalh writes logins into each run's home copy.
# The Hermes image is pinned in profile.json ("image"); evalh passes it as AGENT_IMAGE.
ARG AGENT_IMAGE
FROM ${AGENT_IMAGE}

# The image only lets Hermes write inside its home (HERMES_WRITE_SAFE_ROOT=/opt/data), so it
# would build everything there and not in the workspace. The variable is a list of roots
# (os.pathsep-separated, agent/file_safety.py); add the workspace.
ENV HERMES_WRITE_SAFE_ROOT=/opt/data:/workspace
