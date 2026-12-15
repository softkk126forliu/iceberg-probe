#!/usr/bin/env bash
# ==============================================================================
# Deterministic VPS Deployment & Remote Regression Verification Script
#
# - Verifies Docker container health & HTTP security headers (CSP, X-Frame-Options)
# - Provisions the operator's Initiator API Key (`icb_...`) into a 0600 file
#   outside the Git working tree (`~/.config/iceberg-probe/initiator-credential.txt`)
#   WITHOUT printing the plaintext secret into command logs
# - Verifies authenticated initiator endpoints (`/api/dashboard/probes`, `/api/usage`)
# - Runs the repository's 162 workspace unit tests + 15 eval tests on the VPS
# ==============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
DEFAULT_CRED_DIR="${HOME}/.config/iceberg-probe"
CRED_FILE="${ICEBERG_CRED_FILE:-${DEFAULT_CRED_DIR}/initiator-credential.txt}"
LEGACY_CRED_FILE="${REPO_ROOT}/.initiator-credential.txt"
CONTAINER_NAME="iceberg-probe-app"
PORT="${1:-80}"
BASE_URL="http://127.0.0.1:${PORT}"

echo "=== [1/4] Verifying container /health & security headers on ${BASE_URL} ==="
HEALTH_JSON="$(curl -fsS "${BASE_URL}/health")"
echo "Health response: ${HEALTH_JSON}"

HEADERS="$(curl -fsSI "${BASE_URL}/initiator")"
echo "${HEADERS}" | grep -qi "Content-Security-Policy"
echo "${HEADERS}" | grep -qi "X-Frame-Options: DENY"
echo "${HEADERS}" | grep -qi "Cache-Control: no-store"
echo "Security headers verified: CSP + X-Frame-Options: DENY + Cache-Control: no-store"

echo "=== [2/4] Provisioning Initiator credential (stored in ${CRED_FILE}, mode 0600) ==="
umask 077
mkdir -p -m 700 "$(dirname "${CRED_FILE}")"
if [[ ! -s "${CRED_FILE}" ]] && [[ -s "${LEGACY_CRED_FILE}" ]] && [[ "${CRED_FILE}" != "${LEGACY_CRED_FILE}" ]]; then
  mv "${LEGACY_CRED_FILE}" "${CRED_FILE}"
  chmod 600 "${CRED_FILE}"
  echo "Migrated legacy credential file out of repository to ${CRED_FILE}"
fi
if [[ ! -s "${CRED_FILE}" ]]; then
  INIT_JSON="$(docker exec "${CONTAINER_NAME}" node deploy/create-initiator.mjs "VPS 测试工作台" --json)"
  node -e '
    const fs = require("node:fs");
    const d = JSON.parse(process.argv[1]);
    const lines = [
      "Iceberg Probe — VPS 发起人工作台登录凭证（请妥善保管）",
      "------------------------------------------------------",
      "发起人名称 : " + d.display_name,
      "发起人 ID  : " + d.initiator_id,
      "角色场景   : " + d.role_context,
      "API 凭证   : " + d.api_key,
      "",
    ].join("\n");
    fs.writeFileSync(process.argv[2], lines, { mode: 0o600 });
    console.log("Created initiator_id=" + d.initiator_id + " key_prefix=" + d.key_prefix + "... (saved to file)");
  ' "${INIT_JSON}" "${CRED_FILE}"
else
  echo "Existing credential file found at ${CRED_FILE} (preserved)"
fi
chmod 600 "${CRED_FILE}"

echo "=== [3/4] Verifying authenticated Initiator API endpoints ==="
API_KEY="$(grep -E '^API 凭证' "${CRED_FILE}" | awk -F': ' '{print $2}' | tr -d '\r\n ')"
DASH_STATUS="$(curl -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer ${API_KEY}" "${BASE_URL}/api/dashboard/probes")"
USAGE_STATUS="$(curl -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer ${API_KEY}" "${BASE_URL}/api/usage")"
UNAUTH_STATUS="$(curl -sS -o /dev/null -w '%{http_code}' "${BASE_URL}/api/dashboard/probes")"

if [[ "${DASH_STATUS}" != "200" ]] || [[ "${USAGE_STATUS}" != "200" ]] || [[ "${UNAUTH_STATUS}" != "401" ]]; then
  echo "[FAIL] Unexpected API statuses: dash=${DASH_STATUS} usage=${USAGE_STATUS} unauth=${UNAUTH_STATUS}" >&2
  exit 1
fi
echo "Authenticated API verified: /api/dashboard/probes=200, /api/usage=200, unauthenticated=401"

echo "=== [4/4] Running remote automated unit & eval test suites ==="
cd "${REPO_ROOT}"
npm test
npm run test:evals
echo "=== ALL VPS & AUTOMATED CHECKS PASSED ==="
