#!/usr/bin/env bash
# ==============================================================================
# Iceberg Probe — Pure Docker CLI Lifecycle Helper (Zero docker-compose plugin needed)
#
# Works on hosts that only have `docker` installed (without installing apt packages)
# and safely avoids colliding with existing host services on :443.
#
# Commands:
#   ./deploy/vps-docker.sh up                 Build image & start container
#   ./deploy/vps-docker.sh down               Stop & remove container (keeps SQLite volume)
#   ./deploy/vps-docker.sh status             Show container health & listening port
#   ./deploy/vps-docker.sh logs               Tail container logs
#   ./deploy/vps-docker.sh create-initiator [name]  Mint one-time icb_... key
# ==============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${REPO_ROOT}/.env.vps"
IMAGE_NAME="iceberg-probe:vps"
CONTAINER_NAME="iceberg-probe-app"
VOLUME_NAME="iceberg_probe_data"

if [[ ! -f "${ENV_FILE}" ]]; then
  echo "[ERROR] Missing ${ENV_FILE}. Copy .env.vps.example to .env.vps first." >&2
  exit 1
fi

read_env_var() {
  local key="$1"
  local fallback="$2"
  local val
  val="$(grep -E "^${key}=" "${ENV_FILE}" | tail -n 1 | cut -d= -f2- | tr -d '\r' || true)"
  if [[ -n "${val}" ]]; then
    printf '%s' "${val}"
  else
    printf '%s' "${fallback}"
  fi
}

HTTP_BIND_HOST="$(read_env_var HTTP_BIND_HOST 0.0.0.0)"
HTTP_PORT="$(read_env_var HTTP_PORT 80)"

cmd="${1:-status}"
shift || true

case "${cmd}" in
  up)
    echo "[iceberg-vps] Building Docker image ${IMAGE_NAME}..."
    docker build -t "${IMAGE_NAME}" "${REPO_ROOT}"

    docker volume create "${VOLUME_NAME}" >/dev/null

    if docker ps -a --format '{{.Names}}' | grep -qx "${CONTAINER_NAME}"; then
      echo "[iceberg-vps] Replacing existing container ${CONTAINER_NAME}..."
      docker rm -f "${CONTAINER_NAME}" >/dev/null
    fi

    echo "[iceberg-vps] Starting ${CONTAINER_NAME} on ${HTTP_BIND_HOST}:${HTTP_PORT} -> 4173..."
    docker run -d \
      --name "${CONTAINER_NAME}" \
      --restart unless-stopped \
      --env-file "${ENV_FILE}" \
      -e HOST=0.0.0.0 \
      -e PORT=4173 \
      -e ICEBERG_DB_PATH=/data/iceberg.sqlite \
      -p "${HTTP_BIND_HOST}:${HTTP_PORT}:4173" \
      -v "${VOLUME_NAME}:/data" \
      "${IMAGE_NAME}" >/dev/null

    for _ in $(seq 1 25); do
      if docker exec "${CONTAINER_NAME}" node -e "fetch('http://127.0.0.1:4173/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then
        echo "[iceberg-vps] Container is healthy and listening on ${HTTP_BIND_HOST}:${HTTP_PORT}"
        exit 0
      fi
      sleep 1
    done

    echo "[ERROR] Container did not become healthy in time. Recent logs:" >&2
    docker logs --tail 50 "${CONTAINER_NAME}" >&2 || true
    exit 1
    ;;

  down)
    docker rm -f "${CONTAINER_NAME}"
    ;;

  status)
    docker ps -a --filter "name=^/${CONTAINER_NAME}$"
    ;;

  logs)
    docker logs -f --tail 100 "${CONTAINER_NAME}"
    ;;

  create-initiator)
    name="${1:-VPS 测试工作台}"
    shift || true
    docker exec "${CONTAINER_NAME}" node deploy/create-initiator.mjs "${name}" "$@"
    ;;

  *)
    echo "Usage: $0 {up|down|status|logs|create-initiator [name]}" >&2
    exit 2
    ;;
esac
