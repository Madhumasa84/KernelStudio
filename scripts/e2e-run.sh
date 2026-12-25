#!/usr/bin/env bash
# Runs browser suites from e2e/ against a Jupyter server it starts itself:
# JupyterLab, Jupyter Notebook 7, or JupyterLab behind JupyterHub (E2E_HOST).
#
#   scripts/e2e-run.sh [SUITE...]        default: jupyter restart responsiveness dark repository slowlink idle editor lsp
#
# Each suite gets a fresh fixture from scripts/e2e-workspace.sh, its own
# server on 127.0.0.1, and a folder E2E_DIR/SUITE with the server log, the
# test log, screenshots and results. The server and its kernels are stopped
# after each suite. The exit status is 0 only when every suite passed.
#
# A suite that fails is run once more from scratch, and its first attempt is
# kept in E2E_DIR/SUITE.attempt1. A kernel or a widget that never comes up
# fails a run now and then for reasons outside this project
# (docs/DEVELOPMENT.md); a defect fails both attempts. A pass on the second
# attempt is reported as one, with a warning annotation in GitHub Actions.
#
# Needs jupyterlab (E2E_HOST=notebook: notebook; hub: jupyterhub as well) and
# the kernelstudio wheel in the Python environment, and the test dependencies
# with Playwright's Chromium:
#
#   (cd e2e && pnpm install --frozen-lockfile && pnpm exec playwright-core install chromium)
#
# Environment:
#   PYTHON     interpreter of that environment (default: python3)
#   E2E_DIR    work folder (default: a new folder under ${TMPDIR:-/tmp})
#   E2E_PORT   port on 127.0.0.1 (default: 8899; a hub also uses the next two)
#   E2E_HOST   lab (default), notebook, or hub. A hub has one user, whom the
#              browser signs in, and needs configurable-http-proxy on PATH,
#              or its path in CONFIGURABLE_HTTP_PROXY
#   CHROMIUM   browser binary (default: Playwright's Chromium)
# Anything else (N, BUSY_S, IDLE_P95_MS, ...) is passed on to the suites.
set -uo pipefail

REPO=$(cd "$(dirname "$0")/.." && pwd)
die() { echo "e2e-run: $*" >&2; exit 2; }

PYTHON=$(command -v "${PYTHON:-python3}") || die "${PYTHON:-python3} not found"
PORT=${E2E_PORT:-8899}
URL=http://127.0.0.1:$PORT
# SERVER is the Jupyter server the suites talk to: a hub puts it under /user/NAME.
HOST=${E2E_HOST:-lab}
SERVER=$URL
PROXY=
case $HOST in
  lab) app=jupyterlab ;;
  notebook) app=notebook ;;
  hub)
    app=jupyterhub
    SERVER=$URL/user/demo
    PROXY=$(command -v "${CONFIGURABLE_HTTP_PROXY:-configurable-http-proxy}") ||
      die "E2E_HOST=hub needs configurable-http-proxy (npm install configurable-http-proxy), on PATH or in CONFIGURABLE_HTTP_PROXY" ;;
  *) die "E2E_HOST must be lab, notebook or hub, not $HOST" ;;
esac
[ $# -gt 0 ] || set -- jupyter restart responsiveness dark repository slowlink idle editor lsp
for suite in "$@"; do
  [[ $suite =~ ^[a-z_-]+$ && -f $REPO/e2e/$suite.mjs ]] || die "no suite e2e/$suite.mjs"
done

"$PYTHON" - "$app" <<'EOF' || die "install $app, jupyterlab and the kernelstudio wheel in the environment of $PYTHON"
import sys
from importlib.metadata import version
names = dict.fromkeys(("kernelstudio", sys.argv[1], "jupyterlab", "jupyter_server", "ipykernel", "anywidget"))
print("e2e-run: Python " + sys.version.split()[0] + ", " + ", ".join(f"{n} {version(n)}" for n in names))
EOF

if [ -z "${CHROMIUM:-}" ]; then
  CHROMIUM=$(cd "$REPO/e2e" && node -e 'import("playwright-core").then((p) => console.log(p.chromium.executablePath()))') ||
    die "run 'pnpm install --frozen-lockfile' in e2e/ first"
fi
[ -x "$CHROMIUM" ] || die "no browser at $CHROMIUM; run 'pnpm exec playwright-core install chromium' in e2e/"
export CHROMIUM

DIR=${E2E_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/ks-e2e.XXXXXX")}
mkdir -p "$DIR" && DIR=$(cd "$DIR" && pwd) || die "cannot use $DIR"

# One request with the fixture's token; prints the response body.
http() { # METHOD URL TOKEN
  "$PYTHON" - "$@" <<'EOF'
import sys, urllib.request
method, url, token = sys.argv[1:]
req = urllib.request.Request(url, method=method, headers={"Authorization": "token " + token})
sys.stdout.write(urllib.request.urlopen(req, timeout=10).read().decode())
EOF
}
# The same, to the Jupyter server's REST API.
api() { http "$1" "$SERVER/api/$2" "$3"; } # METHOD PATH TOKEN

server=
marker=
token=
# Suites delete sessions. Verify this is our fixture even if another Jupyter
# server already occupies the port and accepts requests without a token.
owns_workspace() {
  api GET "contents/$marker?content=0" "$token" >/dev/null 2>&1
}
stop_server() {
  [ -n "$server" ] || return 0
  # Kernels first, so each stops its runtime before the server goes away.
  if owns_workspace; then
    for id in $(api GET sessions "$token" 2>/dev/null | "$PYTHON" -c 'import json, sys; print(*[s["id"] for s in json.load(sys.stdin)])' 2>/dev/null); do
      api DELETE "sessions/$id" "$token" >/dev/null 2>&1
    done
  fi
  kill "$server" 2>/dev/null
  wait "$server" 2>/dev/null
  server=
}
trap stop_server EXIT
trap 'exit 130' INT TERM

run_suite() {
  local suite=$1 dir=$DIR/$1 theme= rc
  [ "$suite" = dark ] && theme=dark
  mkdir -m 700 "$dir" || die "use a fresh E2E_DIR: cannot create $dir"
  bash "$REPO/scripts/e2e-workspace.sh" "$dir" $theme >/dev/null || return 1
  token=$(cat "$dir/token") || return 1
  marker=$(mktemp "$dir/ws/ks-fixture-XXXXXXXXXXXX") || return 1
  marker=${marker##*/}
  (
    cd "$dir/ws" || exit 1
    export HOME="$dir/home" CLAUDE_CONFIG_DIR="$dir/agents/claude" CODEX_HOME="$dir/agents/codex" \
      JUPYTER_CONFIG_DIR="$dir/jupyter/config" JUPYTER_DATA_DIR="$dir/jupyter/data" JUPYTER_RUNTIME_DIR="$dir/jupyter/runtime" \
      PATH="$(dirname "$PYTHON"):$PATH"
    if [ "$HOST" = hub ]; then
      mkdir -p "$dir/hub" && cd "$dir/hub" || exit 1
      export E2E_HUB_DIR="$dir" E2E_HUB_PORT="$PORT" E2E_HUB_TOKEN="$token" E2E_HUB_PROXY="$PROXY"
      exec "$PYTHON" -m jupyterhub -f "$REPO/scripts/e2e-hub-config.py"
    fi
    # JupyterLab itself starts a language server that it finds, for notebooks,
    # and shows its messages in dialogs over the page.
    exec "$PYTHON" -m "$app" --no-browser --ip=127.0.0.1 --port="$PORT" --ServerApp.port_retries=0 \
      --LanguageServerManager.autodetect=False \
      --ServerApp.token="$token" --ServerApp.root_dir="$dir/ws"
  ) >"$dir/server.log" 2>&1 &
  server=$!
  local up= asked=
  for _ in $(seq 90); do
    kill -0 "$server" 2>/dev/null || break
    # A hub starts a user's server on request; the suites need it running.
    if [ "$HOST" = hub ] && [ -z "$asked" ] && http POST "$URL/hub/api/users/demo/server" "$token" >/dev/null 2>&1; then asked=1; fi
    if api GET status "$token" >/dev/null 2>&1; then
      owns_workspace && up=1
      break
    fi
    sleep 1
  done
  if [ -z "$up" ]; then
    echo "e2e-run: the server for '$suite' did not start on $URL:" >&2
    tail -n 20 "$dir/server.log" >&2
    stop_server
    return 1
  fi
  (cd "$REPO/e2e" && E2E_HOST=$HOST JUPYTER_URL=$SERVER JUPYTER_TOKEN=$token OUT="$dir/out" node "$suite.mjs") 2>&1 | tee "$dir/test.log"
  rc=${PIPESTATUS[0]}
  stop_server
  return "$rc"
}

failed=
again=
for suite in "$@"; do
  echo "e2e-run: ---- $suite"
  if run_suite "$suite"; then
    echo "e2e-run: $suite passed"
    continue
  fi
  mv -nT "$DIR/$suite" "$DIR/$suite.attempt1" || die "cannot preserve the first attempt for $suite"
  echo "e2e-run: $suite failed; second attempt (the first is kept in $DIR/$suite.attempt1)"
  if run_suite "$suite"; then
    echo "e2e-run: $suite passed on the second attempt"
    again="$again $suite"
  else
    echo "e2e-run: $suite FAILED twice"
    failed="$failed $suite"
  fi
done
echo "e2e-run: logs, screenshots and results are in $DIR"
if [ -n "$again" ]; then
  echo "e2e-run: needed a second attempt:$again"
  [ -z "${GITHUB_ACTIONS:-}" ] || echo "::warning title=Browser suite needed a second attempt::$again (first attempts are in the uploaded artifact)"
fi
[ -z "$failed" ] || { echo "e2e-run: failed:$failed" >&2; exit 1; }
echo "e2e-run: all suites passed ($*)"
