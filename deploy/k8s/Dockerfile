# AIDLC image for Kubernetes (OKE). Slim: prod deps only (--omit=dev drops typescript, @types, pg-mem),
# npm cache cleaned, no build context cruft (.dockerignore). The app runs via tsx (a prod dep); env comes
# from the External-Secrets-synced Secret (envFrom) and the Oracle wallet is a mounted secret file
# (ORACLE_WALLET_DIR=/wallet). git is needed for the engine's clone/push.
FROM node:22-slim
# python3 + venv + pip: so a run can install and test a Python repository inside its own pod.
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates python3 python3-venv python3-pip \
    && ln -sf /usr/bin/python3 /usr/local/bin/python \
    && rm -rf /var/lib/apt/lists/*
# A run pod is throwaway: let `pip install` work without a virtualenv (Debian blocks it by default).
ENV PIP_BREAK_SYSTEM_PACKAGES=1 PIP_NO_CACHE_DIR=1
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev && npm cache clean --force
# Chromium + its system libraries for browser tests (screenshots, video, accessibility, load time). Installed
# to a shared path so the non-root run user can launch it.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN npx playwright install --with-deps chromium && chmod -R a+rX /ms-playwright && rm -rf /var/lib/apt/lists/*
COPY . .
ENV NODE_ENV=production PORT=8787
EXPOSE 8787
# runs as uid 1000 (Deployment securityContext); /work is a writable emptyDir for clones/sandboxes.
CMD ["npx", "tsx", "src/http/server.ts"]
