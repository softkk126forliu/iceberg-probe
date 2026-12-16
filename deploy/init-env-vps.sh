#!/usr/bin/env bash
# ==============================================================================
# Safely initialize .env.vps on the VPS without printing secrets to stdout/logs.
# Reuses OPENROUTER_API_KEY from existing .env if present, and preserves any
# existing ICEBERG_HISTORY_ENCRYPTION_SECRET across re-runs so SQLite history
# remains readable.
# ==============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
TARGET_ENV="${REPO_ROOT}/.env.vps"
SOURCE_ENV="${REPO_ROOT}/.env"

PUBLIC_BASE_URL="${1:-http://127.0.0.1:4173}"
HTTP_PORT="${2:-80}"

umask 077

existing_secret=""
if [[ -f "${TARGET_ENV}" ]]; then
  existing_secret="$(grep -E '^ICEBERG_HISTORY_ENCRYPTION_SECRET=' "${TARGET_ENV}" | tail -n 1 | cut -d= -f2- | tr -d '\r' || true)"
fi
if [[ -z "${existing_secret}" ]] || [[ "${existing_secret}" == "replace_me_with_openssl_rand_base64_32_secret" ]] || [[ "${#existing_secret}" -lt 32 ]]; then
  existing_secret="$(openssl rand -base64 32 | tr -d '\r\n')"
fi

openrouter_key=""
fast_model="deepseek/deepseek-v3.2"
deep_model="anthropic/claude-haiku-4.5"

if [[ -f "${SOURCE_ENV}" ]]; then
  k="$(grep -E '^OPENROUTER_API_KEY=' "${SOURCE_ENV}" | tail -n 1 | cut -d= -f2- | tr -d '\r' || true)"
  if [[ -n "${k}" ]]; then
    openrouter_key="${k}"
  fi
  fm="$(grep -E '^FAST_JUDGE_MODEL=' "${SOURCE_ENV}" | tail -n 1 | cut -d= -f2- | tr -d '\r' || true)"
  if [[ -n "${fm}" ]]; then
    fast_model="${fm}"
  fi
  dm="$(grep -E '^DEEP_GUIDE_MODEL=' "${SOURCE_ENV}" | tail -n 1 | cut -d= -f2- | tr -d '\r' || true)"
  if [[ -n "${dm}" ]]; then
    deep_model="${dm}"
  fi
fi

if [[ -z "${openrouter_key}" ]] && [[ -f "${HOME}/.openrouter_key" ]]; then
  k="$(head -n 1 "${HOME}/.openrouter_key" | tr -d '\r\n ' || true)"
  if [[ -n "${k}" ]]; then
    openrouter_key="${k}"
  fi
fi

llm_mode="mock"
if [[ -n "${openrouter_key}" ]]; then
  llm_mode="openrouter"
fi

cat > "${TARGET_ENV}" <<EOF
CADDY_SITE_ADDRESS=:${HTTP_PORT}
HTTP_BIND_HOST=0.0.0.0
HTTP_PORT=${HTTP_PORT}
ICEBERG_PUBLIC_BASE_URL=${PUBLIC_BASE_URL}
ICEBERG_HISTORY_ENCRYPTION_SECRET=${existing_secret}
LLM_MODE=${llm_mode}
OPENROUTER_API_KEY=${openrouter_key}
OPENROUTER_BASE_URL=https://openrouter.ai/api/v1
FAST_JUDGE_MODEL=${fast_model}
DEEP_GUIDE_MODEL=${deep_model}
ICEBERG_GLOBAL_DAILY_COST_CAP_USD=5.0
ICEBERG_MAX_TURN_COST_USD=0.15
ICEBERG_MAX_TURN_TOKENS=15000
EOF

chmod 600 "${TARGET_ENV}"

echo "[init-env-vps] Prepared ${TARGET_ENV} (mode=${llm_mode}, public=${PUBLIC_BASE_URL}, port=${HTTP_PORT}, fast_model=${fast_model}, deep_model=${deep_model}, secret_len=${#existing_secret})"
