#!/usr/bin/env bash
# Prepares a throwaway workspace for e2e/jupyter.mjs and prints the command
# that starts JupyterLab on it.
#
#   scripts/e2e-workspace.sh DIR [dark]
#
# DIR gets:
#   ws/        the Jupyter root: demo.ipynb and project/ (a small git repo)
#   home/      HOME for the Jupyter server: a neutral shell prompt, a demo
#              git identity and .hushlogin (no login notice with the fixture
#              path), so screenshots show no real user, host or folder name
#   agents/    empty CLAUDE_CONFIG_DIR and CODEX_HOME, so coding agents start
#              at their first-run screens and never see real credentials
#   jupyter/   Jupyter config, data and runtime folders (news popups off)
set -euo pipefail

DIR=${1:?usage: e2e-workspace.sh DIR}
mkdir -p "$DIR"
DIR=$(cd "$DIR" && pwd)
WS=$DIR/ws
rm -rf "$WS" "$DIR/home" "$DIR/agents"
mkdir -p "$WS/project/data" "$DIR/home" "$DIR/agents/claude" "$DIR/agents/codex" \
  "$DIR/jupyter/config/lab/user-settings/@jupyterlab/apputils-extension" "$DIR/jupyter/data" "$DIR/jupyter/runtime"

cat > "$DIR/home/.bashrc" <<'EOF'
PS1='\[\e[32m\]demo\[\e[0m\]:\[\e[34m\]\W\[\e[0m\]$ '
EOF
# Terminals start login shells, which read ~/.profile (not ~/.bashrc).
printf '[ -f ~/.bashrc ] && . ~/.bashrc\n' > "$DIR/home/.profile"
# Login shells print the distribution's notice (with $HOME) unless this exists.
: > "$DIR/home/.hushlogin"
cat > "$DIR/home/.gitconfig" <<'EOF'
[user]
	name = Demo
	email = demo@example.com
[init]
	defaultBranch = main
EOF
echo '{ "fetchNews": "false", "checkForUpdates": false }' \
  > "$DIR/jupyter/config/lab/user-settings/@jupyterlab/apputils-extension/notification.jupyterlab-settings"
# Optional second argument "dark": JupyterLab's dark theme, for e2e/dark.mjs.
THEMES="$DIR/jupyter/config/lab/user-settings/@jupyterlab/apputils-extension/themes.jupyterlab-settings"
if [ "${2:-}" = dark ]; then echo '{ "theme": "JupyterLab Dark" }' > "$THEMES"; else rm -f "$THEMES"; fi

cat > "$WS/demo.ipynb" <<'EOF'
{
 "cells": [
  {"cell_type": "code", "execution_count": null, "id": "launch", "metadata": {}, "outputs": [],
   "source": ["import kernelstudio\n", "studio = kernelstudio.launch(height=760)"]},
  {"cell_type": "code", "execution_count": null, "id": "spare", "metadata": {}, "outputs": [], "source": []}
 ],
 "metadata": {"kernelspec": {"display_name": "Python 3 (ipykernel)", "language": "python", "name": "python3"}},
 "nbformat": 4,
 "nbformat_minor": 5
}
EOF

cd "$WS/project"
cat > README.md <<'EOF'
# Demo project

A small project used to exercise KernelStudio end to end.
EOF
printf '.env\n' > .gitignore
# A fake secret, so the export review can show that .env is never exported.
printf 'HF_TOKEN=hf_fake_token_for_tests_0000000000\n' > .env
python3 - <<'EOF'
import random
random.seed(7)
rows = ["id,species,length,width"]
for i in range(300):
    sp = random.choice(["setosa", "versicolor", "virginica"])
    rows.append(f"{i},{sp},{random.uniform(4, 8):.2f},{random.uniform(2, 4.5):.2f}")
open("data/iris_sample.csv", "w").write("\n".join(rows) + "\n")
EOF
cat > train.py <<'EOF'
"""Tiny CPU-only experiment: logistic regression with numpy-free pure Python."""
import math
import random

from kernelstudio import Experiment

random.seed(0)
data = [(x, 1 if x + random.gauss(0, 0.5) > 0 else 0) for x in [random.uniform(-3, 3) for _ in range(400)]]
run = Experiment("demo-logreg", params={"lr": 0.1, "epochs": 30})
w, b = 0.0, 0.0
for epoch in range(30):
    loss, gw, gb = 0.0, 0.0, 0.0
    for x, y in data:
        p = 1 / (1 + math.exp(-(w * x + b)))
        loss -= y * math.log(p + 1e-9) + (1 - y) * math.log(1 - p + 1e-9)
        gw += (p - y) * x
        gb += p - y
    w -= 0.1 * gw / len(data)
    b -= 0.1 * gb / len(data)
    acc = sum((1 / (1 + math.exp(-(w * x + b))) > 0.5) == bool(y) for x, y in data) / len(data)
    run.log({"loss": loss / len(data), "accuracy": acc}, step=epoch)
run.finish()
print(f"done: w={w:.3f} b={b:.3f} accuracy={acc:.3f}")
EOF
HOME=$DIR/home git init -q
HOME=$DIR/home git add -A
HOME=$DIR/home git commit -q -m "Initial commit"

TOKEN=$(python3 -c 'import secrets; print(secrets.token_hex(16))')
echo "$TOKEN" > "$DIR/token"
cat <<EOF
Workspace ready in $WS. Start JupyterLab (with jupyterlab and the kernelstudio
wheel installed in the active Python environment):

  cd "$WS" && HOME="$DIR/home" CLAUDE_CONFIG_DIR="$DIR/agents/claude" CODEX_HOME="$DIR/agents/codex" \\
    JUPYTER_CONFIG_DIR="$DIR/jupyter/config" JUPYTER_DATA_DIR="$DIR/jupyter/data" JUPYTER_RUNTIME_DIR="$DIR/jupyter/runtime" \\
    jupyter-lab --no-browser --ip=127.0.0.1 --port=8899 --ServerApp.token=$TOKEN --ServerApp.root_dir="$WS"

Then run the test:

  cd e2e && JUPYTER_TOKEN=$TOKEN E2E_LAUNCH_AGENTS=1 OUT=../docs/screenshots/jupyterlab node jupyter.mjs
EOF
