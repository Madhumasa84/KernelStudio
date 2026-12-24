#!/usr/bin/env bash
S=<scratch>
for HOW in "$@"; do
  W=$S/e2e-slider-$HOW
  PATH=$S/venv312/bin:$PATH <repo>/scripts/e2e-workspace.sh $W >/dev/null
  setsid $S/start_lab.sh $W 8899 > $S/logs/lab-slider-$HOW.log 2>&1 &
  LAB=$!
  for i in $(seq 1 60); do curl -sf -H "Authorization: token $(cat $W/token)" http://127.0.0.1:8899/api/status >/dev/null && break; sleep 1; done
  (cd $S && JUPYTER_TOKEN=$(cat $W/token) RESTART=$HOW timeout 400 node $S/slider_restart.mjs 2>&1 | tail -1)
  echo "  kernel subshell errors: $(grep -c 'KeyError' $S/logs/lab-slider-$HOW.log)"
  kill -TERM -- -$LAB 2>/dev/null; wait $LAB 2>/dev/null
  for i in $(seq 1 30); do pgrep -f "ipykernel_launcher" >/dev/null || break; sleep 1; done
done
