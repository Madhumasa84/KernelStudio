# MuJoCo robotics demo (optional)

Simulates a small pendulum/cart model on the CPU and renders frames
headlessly. MuJoCo is **not** a KernelStudio dependency; install it only if
you want this demo:

```bash
pip install mujoco imageio
MUJOCO_GL=egl python simulate.py      # GPU/EGL rendering if available
MUJOCO_GL=osmesa python simulate.py   # pure-CPU software rendering
```

If neither EGL nor OSMesa is available, `simulate.py --no-render` still runs
the physics and logs metrics. The resulting `outputs/rollout.gif` opens in
the KernelStudio image viewer.
