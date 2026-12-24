#!/usr/bin/env bash
# usage: start_lab.sh DIR PORT   (DIR prepared by scripts/e2e-workspace.sh)
set -eu
DIR=$1; PORT=$2; S=<scratch>
export PATH=$S/venv312/bin:$PATH
cd "$DIR/ws"
exec env HOME="$DIR/home" CLAUDE_CONFIG_DIR="$DIR/agents/claude" CODEX_HOME="$DIR/agents/codex" \
  JUPYTER_CONFIG_DIR="$DIR/jupyter/config" JUPYTER_DATA_DIR="$DIR/jupyter/data" JUPYTER_RUNTIME_DIR="$DIR/jupyter/runtime" \
  jupyter-lab --no-browser --ip=127.0.0.1 --port=$PORT --ServerApp.token=$(cat "$DIR/token") --ServerApp.root_dir="$DIR/ws"
