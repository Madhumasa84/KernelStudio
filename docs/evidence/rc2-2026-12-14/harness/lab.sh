#!/usr/bin/env bash
# usage: lab.sh DIR PORT [PYTHONPATH]  -- JupyterLab on an e2e-workspace.sh fixture, venv312
set -eu
DIR=$1; PORT=$2; S=<scratch>
export PATH=$S/venv312/bin:$PATH
[ -n "${3:-}" ] && export PYTHONPATH=$3
cd "$DIR/ws"
exec env HOME="$DIR/home" CLAUDE_CONFIG_DIR="$DIR/agents/claude" CODEX_HOME="$DIR/agents/codex" \
  JUPYTER_CONFIG_DIR="$DIR/jupyter/config" JUPYTER_DATA_DIR="$DIR/jupyter/data" JUPYTER_RUNTIME_DIR="$DIR/jupyter/runtime" \
  jupyter-lab --no-browser --ip=127.0.0.1 --port=$PORT --IdentityProvider.token=<redacted> "$DIR/token") --ServerApp.root_dir="$DIR/ws"
