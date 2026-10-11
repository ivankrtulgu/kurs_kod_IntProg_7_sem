# syntax=docker/dockerfile:1
#
# Frontend image — React 18 + Vite build, served by nginx (docs/architecture.md §8).
# Two stages: node builds `dist/`, nginx serves it. Node and its ~400 MB of
# node_modules never reach the runtime image.
#
# Files owned by the frontend agent that this image consumes (not created here):
#   package.json, package-lock.json?, tsconfig*.json, vite.config.ts, index.html, src/

# ─── Stage 1: build ──────────────────────────────────────────────────────────
FROM node:22-alpine AS build

WORKDIR /app

# npm noise off so `docker compose build` output stays readable.
#
# DELIBERATELY NOT SET: NODE_ENV=production. npm treats it as "omit
# devDependencies", and every build tool in this project (vite, typescript,
# @vitejs/plugin-react) is a devDependency — `npm ci` with NODE_ENV=production
# would install react but not vite, and `npm run build` would die with
# "vite: not found". Vite already minifies on its own, so NODE_ENV buys nothing.
ENV NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false

# Manifests first: `npm ci`/`npm install` is re-run only when they change,
# never on a src/ edit.
#
# npm ci vs npm install — why the conditional:
#   `npm ci` is the reproducible, correct choice (installs exactly the lockfile),
#   but it HARD FAILS when there is no package-lock.json. package.json /
#   package-lock.json are owned by another agent, so we must not assume the
#   lockfile exists. Therefore: use `npm ci` when a lockfile is present, and
#   fall back to `npm install` when it is not. A committed package-lock.json
#   always takes the `npm ci` path, so the reproducible build is the default
#   path and the fallback is only a bootstrap convenience.
COPY package.json package-lock.json* ./
RUN set -eux; \
    if [ -f package-lock.json ]; then \
        echo ">>> package-lock.json found: using npm ci (reproducible)"; \
        npm ci --no-audit --no-fund; \
    else \
        echo ">>> no package-lock.json: falling back to npm install"; \
        npm install --no-audit --no-fund; \
    fi; \
    npm cache clean --force

# Config + sources. index.html / vite.config.ts / tsconfig*.json live at the
# context root (per docs/architecture.md §1), sources under src/.
COPY . .

# Vite defaults to `vite build` -> ./dist (overridable via package.json scripts;
# this is the default for create-vite + vite@5).
RUN set -eux; \
    npm run build; \
    test -f dist/index.html

# ─── Stage 2: runtime ────────────────────────────────────────────────────────
FROM nginx:1.27-alpine AS runtime

# Remove the image's bundled default site so only our nginx.conf config is used
# (otherwise /usr/share/nginx/html/index.html from the base image would shadow
# the SPA on "/").
RUN rm -f /etc/nginx/conf.d/default.conf

COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist/ /usr/share/nginx/html/

# nginx:alpine's master runs as root and drops worker privileges to `nginx`;
# that is the image's own entrypoint behaviour and needs uid 0, so the runtime
# stage intentionally does not switch to a non-root user. The container exposes
# only port 80 and holds no secrets.

EXPOSE 80

HEALTHCHECK --interval=10s --timeout=5s --start-period=5s --retries=5 \
    CMD ["nginx", "-t"]

CMD ["nginx", "-g", "daemon off;"]
