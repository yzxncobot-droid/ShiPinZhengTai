#!/usr/bin/env bash
set -euo pipefail

# Resolve pnpm (preinstalled, Corepack, or npx fallback)
if command -v pnpm >/dev/null 2>&1; then
  PNPM_CMD=(pnpm)
elif command -v corepack >/dev/null 2>&1; then
  export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
  PNPM_CMD=(corepack pnpm)
else
  PNPM_CMD=(npx --yes pnpm@10.34.9)
fi

# Always install devDependencies (vite, esbuild, tsx) even if NODE_ENV=production is set in Netlify UI
"${PNPM_CMD[@]}" install --no-frozen-lockfile --prod=false

"${PNPM_CMD[@]}" --filter @workspace/api-server run build
PORT="${PORT:-3000}" BASE_PATH="${BASE_PATH:-/}" NODE_ENV=production \
  "${PNPM_CMD[@]}" --filter @workspace/yzu-video run build

DB_URL="${NEON_DATABASE_URL:-${NETLIFY_DATABASE_URL:-${DATABASE_URL:-}}}"
if [ -n "${DB_URL}" ]; then
  (cd lib/db && "${PNPM_CMD[@]}" exec drizzle-kit push --force --config ./drizzle.config.ts) \
    || echo "[netlify-build] drizzle-kit push failed (non-fatal)"
  node artifacts/api-server/dist/migrate.mjs \
    || echo "[netlify-build] startup migrations failed (non-fatal)"
else
  echo "[netlify-build] No NEON_DATABASE_URL / NETLIFY_DATABASE_URL / DATABASE_URL set — skipping migrations"
fi
