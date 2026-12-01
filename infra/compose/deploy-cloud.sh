#!/usr/bin/env bash
set -euo pipefail

# One-command Rakazo Cloud Control Plane deployer (Postgres + Migrate + API + Worker + Web + Caddy HTTPS)
# Usage:
#   bash infra/compose/deploy-cloud.sh rakazo.example.com
#   # or edit .env.cloud first and run:
#   bash infra/compose/deploy-cloud.sh

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
COMPOSE_FILE="${ROOT_DIR}/infra/compose/docker-compose.prod.yml"
ENV_FILE="${RAKAZO_CLOUD_ENV_FILE:-${ROOT_DIR}/.env.cloud}"
DOMAIN="${1:-}"

need_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Error: required command '$1' not found." >&2
    exit 1
  fi
}

need_cmd docker
need_cmd openssl

if ! docker compose version >/dev/null 2>&1; then
  echo "Error: Docker Compose plugin ('docker compose') is required." >&2
  exit 1
fi

if [[ ! -f "${ENV_FILE}" ]]; then
  cp "${ROOT_DIR}/infra/compose/.env.cloud.example" "${ENV_FILE}"
  chmod 600 "${ENV_FILE}"
  echo "Created ${ENV_FILE} from template."
fi

set_kv() {
  local key="$1"
  local val="$2"
  if grep -qE "^${key}=" "${ENV_FILE}"; then
    local tmp
    tmp="$(mktemp)"
    awk -v k="${key}" -v v="${val}" '
      BEGIN { FS="="; OFS="=" }
      $1 == k { print k, v; next }
      { print }
    ' "${ENV_FILE}" > "${tmp}"
    mv "${tmp}" "${ENV_FILE}"
  else
    printf '%s=%s\n' "${key}" "${val}" >> "${ENV_FILE}"
  fi
}

get_kv() {
  local key="$1"
  awk -v k="${key}" -F= '$1 == k { sub(/^[^=]*=/, ""); print; exit }' "${ENV_FILE}"
}

if [[ -n "${DOMAIN}" ]]; then
  DOMAIN="${DOMAIN#https://}"
  DOMAIN="${DOMAIN#http://}"
  DOMAIN="${DOMAIN%%/*}"
  set_kv "RAKAZO_HOST" "${DOMAIN}"
  set_kv "WEB_ORIGIN" "https://${DOMAIN}"
  set_kv "BETTER_AUTH_URL" "https://${DOMAIN}"
  set_kv "RAKAZO_CLOUD_DAEMON_SERVER_URL" "https://${DOMAIN}"
fi

CURRENT_HOST="$(get_kv RAKAZO_HOST)"
if [[ -z "${CURRENT_HOST}" || "${CURRENT_HOST}" == "rakazo.example.com" ]]; then
  echo "Error: please pass your domain or set RAKAZO_HOST in ${ENV_FILE}:" >&2
  echo "  bash infra/compose/deploy-cloud.sh rakazo.yourdomain.com" >&2
  exit 1
fi

for key in POSTGRES_PASSWORD POSTGRES_APP_PASSWORD; do
  if [[ -z "$(get_kv "${key}")" ]]; then
    set_kv "${key}" "$(openssl rand -hex 16)"
  fi
done

for key in BETTER_AUTH_SECRET ENCRYPTION_KEY SCREEN_PROXY_SECRET; do
  if [[ -z "$(get_kv "${key}")" ]]; then
    set_kv "${key}" "$(openssl rand -hex 32)"
  fi
done

chmod 600 "${ENV_FILE}"

echo "Building Rakazo Cloud Control Plane image (rakazo/app:local)..."
docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" build api web

echo "Starting PostgreSQL, running migrations, and launching API + Worker + Web + Caddy..."
docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" up -d postgres migrate api worker web caddy

echo
echo "================================================================"
echo "Rakazo Cloud Control Plane is starting at: https://${CURRENT_HOST}"
echo "Env file: ${ENV_FILE}"
echo "Check status: docker compose --env-file ${ENV_FILE} -f ${COMPOSE_FILE} ps"
echo "View logs:    docker compose --env-file ${ENV_FILE} -f ${COMPOSE_FILE} logs -f api caddy"
echo "Pair a local machine:"
echo "  rakazo-daemon login https://${CURRENT_HOST}"
echo "  rakazo-daemon start"
echo "================================================================"
