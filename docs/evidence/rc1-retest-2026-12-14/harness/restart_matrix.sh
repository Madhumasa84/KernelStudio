#!/usr/bin/env bash
# usage: restart_matrix.sh LABEL MODE...   runs api_restart_ctl.mjs per MODE on a fresh Lab
S=<scratch>; LABEL=$1; shift
for MODE in "$@"; do
  W=$S/e2e-ctl-$LABEL-$MODE
  PATH=$S/venv312/bin:$PATH <repo>/scripts/e2e-workspace.sh $W >/dev/null
  setsid $S/start_lab.sh $W 8899 > $S/logs/lab-ctl-$LABEL-$MODE.log 2>&1 &
  LAB=$!
  for i in $(seq 1 60); do curl -sf -H "Authorization: token $(cat $W/token)" http://127.0.0.1:8899/api/status >/dev/null && break; sleep 1; done
  (cd $S && JUPYTER_TOKEN=$(cat $W/token) MODE=$MODE timeout 300 node $S/api_restart_ctl.mjs 2>&1 | tail -1 | cut -c1-400)
  echo "  kernel log: $(grep -c 'KeyError\|Unknown subshell' $S/logs/lab-ctl-$LABEL-$MODE.log) subshell errors"
  kill -TERM -- -$LAB 2>/dev/null; wait $LAB 2>/dev/null; for i in $(seq 1 30); do pgrep -f "ipykernel_launcher|kernelstudio-runtime" >/dev/null || break; sleep 1; done; sleep 2
done
