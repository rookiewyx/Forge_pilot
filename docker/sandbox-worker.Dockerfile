ARG NODE_IMAGE=node:24-bookworm-slim
FROM ${NODE_IMAGE}
RUN apt-get update \
    && apt-get install -y --no-install-recommends git ripgrep \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /workspace /opt/forgepilot
COPY docker/sandbox-worker.mjs /opt/forgepilot/worker.mjs
ENV HOME=/tmp GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
WORKDIR /workspace
USER node
CMD ["sleep", "infinity"]
