#!/bin/sh
set -eu
# Build DATABASE_URL for Cloud SQL unix socket when only DB_PASSWORD is injected.
# No defaults: a missing value must never silently point a service at another environment's database.
if [ -z "${DATABASE_URL:-}" ] && [ -n "${DB_PASSWORD:-}" ]; then
  for var in DATABASE_USER DATABASE_NAME DATABASE_HOST; do
    eval "val=\${$var:-}"
    if [ -z "$val" ]; then
      echo "DB_PASSWORD is set but $var is missing; refusing to start." >&2
      exit 1
    fi
  done
  USER="$DATABASE_USER"
  NAME="$DATABASE_NAME"
  HOST="$DATABASE_HOST"
  PASS=$(printf '%s' "$DB_PASSWORD" | sed -e 's/%/%25/g' -e 's/@/%40/g' -e 's/:/%3A/g' -e 's|/|%2F|g' -e 's/#/%23/g' -e 's/?/%3F/g' -e 's/&/%26/g' -e 's/+/%2B/g' -e 's/ /%20/g')
  export DATABASE_URL="postgresql://${USER}:${PASS}@localhost/${NAME}?host=${HOST}&schema=public"
fi

# Always apply pending Prisma migrations on boot (additive only; never db push / reset).
# A failed migration MUST stop this process before the API listens.
# Cloud Run: if the container exits before binding the port, the revision never becomes Ready;
# traffic stays on the previous Ready revision (verify rollout policy on deploy — do not assume
# a hung/half-started process is unreachable). Health (/health) is registered only after Nest boots,
# which is after this entrypoint's migrate step succeeds.
if [ -z "${DATABASE_URL:-}" ]; then
  echo "DATABASE_URL is not set; refusing to start (required for prisma migrate deploy)." >&2
  exit 1
fi

# DEV-only history mismatch repair (190000 vs 180000 referral; orphan Kaizentrix row).
# Idempotent no-op when history is already clean. Repair failure on DEV is logged and migrate
# is still attempted; migrate failure itself is always fail-closed (all environments).
echo "entrypoint: node=$(node -v) pwd=$(pwd)"
ls -la ./scripts ./generated/prisma/index.js ./prisma/schema.prisma 2>&1 || true
if [ -f ./scripts/repair-referral-migration-history.cjs ]; then
  echo "entrypoint: repairing referral migration history…"
  if ! node ./scripts/repair-referral-migration-history.cjs; then
    if [ "${K_SERVICE:-}" = "careerbridge-api-dev" ]; then
      echo "entrypoint: repair failed on DEV; continuing to migrate (migrate remains fail-closed)" >&2
    else
      echo "entrypoint: referral migration history repair failed; refusing to start." >&2
      exit 1
    fi
  fi
else
  echo "entrypoint: repair script missing; continuing"
fi

echo "entrypoint: running prisma migrate deploy…"
if ! npx --yes prisma@6 migrate deploy --schema=./prisma/schema.prisma; then
  echo "entrypoint: prisma migrate deploy failed; refusing to start (fail-closed)." >&2
  exit 1
fi
echo "entrypoint: migrations ok"
echo "entrypoint: starting API"

exec node dist/main.js
