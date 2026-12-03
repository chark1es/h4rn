#!/usr/bin/env bash
# Live Gitea/Forgejo tests for rein-forge.
#
#   ./scripts/test-forges.sh            # Gitea in Docker
#   ./scripts/test-forges.sh --forgejo  # Forgejo instead of Gitea
#   ./scripts/test-forges.sh --github   # also run the read-only GitHub test
#   ./scripts/test-forges.sh --ui       # also drive the UI against the seeded PR
#
# The script owns the lifecycle. It starts a real Gitea (or Forgejo) container
# on a free port, creates an admin user and token through the forge's own CLI,
# seeds a repository, a feature branch, a pull request, a commit status and a
# comment through the HTTP API, runs the `#[ignore]`d live tests, and always
# removes the container (also on failure). Nothing is mocked.
#
# The GitHub test is read-only and only runs with --github and a token in
# REIN_GITHUB_TOKEN; it never writes to the repository.
set -euo pipefail
# shellcheck source=lib/legacy-env.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/legacy-env.sh"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# cargo is not necessarily on PATH in a non-login shell.
export PATH="${HOME}/.cargo/bin:${PATH}"

RUN_GITHUB=0
RUN_UI=0
KIND=gitea
for arg in "$@"; do
  case "$arg" in
    --forgejo) KIND=forgejo ;;
    --github) RUN_GITHUB=1 ;;
    --ui) RUN_UI=1 ;;
    -h|--help)
      sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "unknown argument: $arg" >&2
      exit 2
      ;;
  esac
done

# Docker Desktop on WSL exposes the CLI as docker.exe but not the socket.
if [[ -z "${DOCKER:-}" ]]; then
  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    DOCKER=docker
  elif [[ -x "/mnt/c/Program Files/Docker/Docker/resources/bin/docker.exe" ]]; then
    DOCKER="/mnt/c/Program Files/Docker/Docker/resources/bin/docker.exe"
  else
    echo "docker is not reachable; start Docker Desktop or set DOCKER" >&2
    exit 1
  fi
fi

if [[ "$KIND" == "forgejo" ]]; then
  IMAGE="${REIN_FORGEJO_IMAGE:-codeberg.org/forgejo/forgejo:9}"
  CONTAINER="rein-forgejo-it-${RANDOM}-$$"
else
  IMAGE="${REIN_GITEA_IMAGE:-gitea/gitea:1.22}"
  CONTAINER="rein-gitea-it-${RANDOM}-$$"
fi
PORT="${REIN_GITEA_PORT:-}"
if [[ -n "$PORT" ]]; then
  PUBLISH=(-p "${PORT}:3000")
  ROOT_URL="http://127.0.0.1:${PORT}/"
else
  # Let Docker pick a host port. A free port chosen inside WSL can fall into
  # the Windows Hyper-V excluded range and fail to bind.
  PUBLISH=(-p 3000)
  ROOT_URL="http://127.0.0.1:3000/"
fi
ADMIN=rein-admin
ADMIN_PASSWORD="rein-Admin-Passw0rd!"
REPO="${ADMIN}/forge-smoke"
FEATURE=feature

cleanup() {
  local status=$?
  if [[ "${CLEANED_UP:-0}" == "1" ]]; then
    exit "$status"
  fi
  CLEANED_UP=1
  set +e
  echo "--- removing container ${CONTAINER}"
  "$DOCKER" rm -f "$CONTAINER" >/dev/null 2>&1 || true
  if [[ $status -ne 0 ]]; then
    echo "--- forge tests failed with exit code ${status}"
  fi
  exit "$status"
}
trap cleanup EXIT INT TERM

wait_for_url() {
  # Docker Desktop on WSL can take two minutes to finish a first-run install
  # and open the web listener, so wait longer than a warm container needs.
  local url=$1 tries=${2:-${REIN_FORGE_WAIT_TRIES:-240}}
  for ((i = 1; i <= tries; i++)); do
    if curl -fsS "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  echo "--- timed out waiting for ${url}" >&2
  "$DOCKER" logs --tail=100 "$CONTAINER" >&2 || true
  return 1
}

api() {
  local method=$1 path=$2 body=${3:-}
  if [[ -n "$body" ]]; then
    curl -fsS -X "$method" "${BASE}${path}" \
      -H "Authorization: token ${TOKEN}" \
      -H 'Content-Type: application/json' \
      -d "$body"
  else
    curl -fsS -X "$method" "${BASE}${path}" \
      -H "Authorization: token ${TOKEN}"
  fi
}

json_field() {
  python3 -c 'import sys,json; print(json.load(sys.stdin)[sys.argv[1]])' "$1"
}

echo "--- starting ${IMAGE}"
"$DOCKER" run -d --name "$CONTAINER" \
  "${PUBLISH[@]}" \
  -e "GITEA__database__DB_TYPE=sqlite3" \
  -e "GITEA__database__PATH=/data/gitea/gitea.db" \
  -e "GITEA__server__ROOT_URL=${ROOT_URL}" \
  -e "GITEA__server__HTTP_PORT=3000" \
  -e "GITEA__server__DISABLE_SSH=true" \
  -e "GITEA__security__INSTALL_LOCK=true" \
  -e "GITEA__service__DISABLE_REGISTRATION=true" \
  -e "GITEA__repository__DEFAULT_BRANCH=main" \
  -e "GITEA__log__LEVEL=Warn" \
  "$IMAGE" >/dev/null

if [[ -z "$PORT" ]]; then
  MAPPING="$("$DOCKER" port "$CONTAINER" 3000/tcp | head -1 | tr -d '\r')"
  PORT="${MAPPING##*:}"
  [[ -n "$PORT" ]] || {
    echo "--- could not discover the published port" >&2
    exit 1
  }
fi
BASE="http://127.0.0.1:${PORT}"
echo "--- ${IMAGE} listening on ${BASE}"

wait_for_url "${BASE}/api/v1/version"

BINARY="$("$DOCKER" exec --user git "$CONTAINER" sh -c 'command -v gitea || command -v forgejo' | tr -d '\r')"
echo "--- creating admin ${ADMIN} with ${BINARY}"

# The container may accept HTTP before the CLI database is ready.
for ((i = 1; i <= 60; i++)); do
  if "$DOCKER" exec --user git "$CONTAINER" "$BINARY" admin user create \
    --username "$ADMIN" --password "$ADMIN_PASSWORD" \
    --email "admin@rein.test" --admin --must-change-password=false >/dev/null 2>&1; then
    break
  fi
  if "$DOCKER" exec --user git "$CONTAINER" "$BINARY" admin user list 2>/dev/null | grep -q "$ADMIN"; then
    break
  fi
  sleep 1
  if [[ $i -eq 60 ]]; then
    echo "--- could not create the admin user" >&2
    "$DOCKER" logs --tail=100 "$CONTAINER" >&2 || true
    exit 1
  fi
done

TOKEN="$("$DOCKER" exec --user git "$CONTAINER" "$BINARY" admin user generate-access-token \
  --username "$ADMIN" --token-name "rein-smoke-${RANDOM}" --scopes all --raw | tr -d '\r')"
[[ -n "$TOKEN" ]] || {
  echo "--- could not mint an access token" >&2
  exit 1
}

echo "--- seeding ${REPO}"
api POST /api/v1/user/repos \
  "{\"name\":\"forge-smoke\",\"description\":\"rein forge smoke test\",\"private\":true,\"auto_init\":true,\"default_branch\":\"main\"}" >/dev/null

CONTENT="$(printf 'first line\n' | base64 | tr -d '\n')"
api POST "/api/v1/repos/${REPO}/contents/feature.txt" \
  "{\"content\":\"${CONTENT}\",\"message\":\"add the feature file\",\"new_branch\":\"${FEATURE}\"}" >/dev/null

# A second commit, with a message body, so the Commits tab has an order to show.
SECOND="$(printf 'second line\n' | base64 | tr -d '\n')"
api POST "/api/v1/repos/${REPO}/contents/second.txt" \
  "{\"content\":\"${SECOND}\",\"message\":\"add the second file\\n\\nIt has a body line.\",\"branch\":\"${FEATURE}\"}" >/dev/null

PR_JSON="$(api POST "/api/v1/repos/${REPO}/pulls" \
  "{\"title\":\"Add the feature file\",\"body\":\"Smoke test for the rein forge client.\",\"head\":\"${FEATURE}\",\"base\":\"main\"}")"
PR_NUMBER="$(printf '%s' "$PR_JSON" | json_field number)"
HEAD_SHA="$(printf '%s' "$PR_JSON" | python3 -c 'import sys,json; print(json.load(sys.stdin)["head"]["sha"])')"

api POST "/api/v1/repos/${REPO}/statuses/${HEAD_SHA}" \
  "{\"state\":\"success\",\"context\":\"rein/smoke\",\"description\":\"docker ${KIND} smoke test\",\"target_url\":\"${BASE}/\"}" >/dev/null

api POST "/api/v1/repos/${REPO}/issues/${PR_NUMBER}/comments" \
  '{"body":"Seed comment for the rein forge smoke test."}' >/dev/null

# Re-record the Gitea fixtures the unit tests replay (opt in; they are checked in).
if [[ -n "${REIN_RECORD_FIXTURES:-}" ]]; then
  mkdir -p "$REIN_RECORD_FIXTURES"
  api GET "/api/v1/repos/${REPO}/pulls/${PR_NUMBER}/commits?limit=50&verification=false&files=false" \
    >"$REIN_RECORD_FIXTURES/gitea_pr_commits.recorded.json"
  api GET "/api/v1/repos/${REPO}/commits/${HEAD_SHA}/statuses?limit=100" \
    >"$REIN_RECORD_FIXTURES/gitea_statuses.recorded.json"
  api GET "/api/v1/repos/${REPO}/pulls/${PR_NUMBER}" \
    >"$REIN_RECORD_FIXTURES/gitea_pr.recorded.json"
  echo "--- recorded fixtures into ${REIN_RECORD_FIXTURES}"
fi

echo "--- running live ${KIND} tests against ${BASE}"
REIN_GITEA_URL="$BASE" \
REIN_GITEA_TOKEN="$TOKEN" \
REIN_GITEA_REPO="$REPO" \
REIN_GITEA_PR="$PR_NUMBER" \
REIN_GITEA_KIND="$KIND" \
  cargo test -p rein-forge --test wiremock_clients -- --ignored live_gitea_read_and_write --test-threads=1

if [[ "$RUN_UI" == "1" ]]; then
  echo "--- running the forge UI e2e against ${BASE}"
  REIN_GITEA_URL="$BASE" \
  REIN_GITEA_TOKEN="$TOKEN" \
  REIN_GITEA_REPO="$REPO" \
  REIN_GITEA_PR="$PR_NUMBER" \
  REIN_GITEA_KIND="$KIND" \
    node apps/ui/scripts/forge-e2e.mjs
fi

if [[ "$RUN_GITHUB" == "1" ]]; then
  if [[ -z "${REIN_GITHUB_TOKEN:-}" ]]; then
    echo "--- skipping the read-only GitHub test: REIN_GITHUB_TOKEN is unset" >&2
  else
    echo "--- running the read-only GitHub test"
    cargo test -p rein-forge --test wiremock_clients -- --ignored live_github_read_only --test-threads=1
  fi
fi
