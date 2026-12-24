#!/usr/bin/env bash
# Final installed-wheel smoke on the final rc2 wheel (f5bfb133). Do not edit while running.
S=<scratch>; R=<repo>
export JUPYTER_URL=http://127.0.0.1:8899
WHL=$R/dist/kernelstudio-0.1.0rc2-py3-none-manylinux2014_x86_64.manylinux_2_17_x86_64.whl
$S/venv312/bin/pip install -q --no-deps --force-reinstall $WHL
rm -rf $S/final3; mkdir -p $S/final3
for IPK in 7.4.0 7.3.0; do
  $S/venv312/bin/pip install -q --no-deps --force-reinstall $S/ipk/dl/ipykernel-$IPK-py3-none-any.whl
  $S/venv312/bin/python -c "import ipykernel.kernelapp, ipykernel.ipkernel" && $S/venv312/bin/python -m ipykernel_launcher --version >/dev/null 2>&1
  run() { NAME=k-$IPK-$1; shift; "$S/tools/with_lab.sh" $NAME - "$@" > $S/final3/$NAME.out 2>&1; echo "$NAME exit=$? $(tail -1 $S/final3/$NAME.out | cut -c1-200)"; }
  run jupyter env E2E_LAUNCH_AGENTS=1 node jupyter.mjs
  run resp-1 env N=40 BUSY_S=30 node responsiveness.mjs
  if [ $IPK = 7.4.0 ]; then
    run restart node restart.mjs
    KERNELSTUDIO_WHEEL=$WHL run qs-kaggle env NB=kaggle node quickstart.mjs
    KERNELSTUDIO_WHEEL=$WHL run qs-colab env NB=colab node quickstart.mjs
  fi
done
echo SUITE DONE
