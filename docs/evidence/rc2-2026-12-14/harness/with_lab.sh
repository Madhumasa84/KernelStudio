#!/usr/bin/env bash
# usage: with_lab.sh NAME PYTHONPATH(or -) CMD...   fresh fixture + Lab on 8899, runs CMD in e2e/ with JUPYTER_TOKEN, then stops Lab
S=<scratch>; NAME=$1; PP=$2; shift 2
W=$S/run-$NAME
PATH=$S/venv312/bin:$PATH <repo>/scripts/e2e-workspace.sh $W ${DARK:-} >/dev/null
# COPY: files the test expects in the notebook root (interactive.mjs).
[ -n "${COPY:-}" ] && cp $COPY $W/ws/
[ "$PP" = - ] && PP=
setsid $S/tools/lab.sh $W 8899 $PP > $S/logs/lab-$NAME.log 2>&1 &
LAB=$!
for i in $(seq 1 60); do curl -sf -H "Authorization: token $(cat $W/token)" http://127.0.0.1:8899/api/status >/dev/null && break; sleep 1; done
(cd <repo>/e2e && JUPYTER_TOKEN=$(cat $W/token) OUT=$S/out-$NAME "$@")
RC=$?
kill -TERM -- -$LAB 2>/dev/null; wait $LAB 2>/dev/null
for i in $(seq 1 30); do pgrep -f "ipykernel_launcher|kernelstudio-runtime" >/dev/null || break; sleep 1; done
exit $RC
