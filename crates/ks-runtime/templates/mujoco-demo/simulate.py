"""Headless MuJoCo rollout: a damped pendulum driven by a PD controller."""
import argparse
import os

os.environ.setdefault("MUJOCO_GL", "egl")

import mujoco  # noqa: E402
import numpy as np  # noqa: E402

try:
    from kernelstudio import Experiment
except ImportError:
    Experiment = None

XML = """
<mujoco>
  <option timestep="0.005"/>
  <worldbody>
    <light pos="0 0 3"/>
    <geom type="plane" size="2 2 0.1" rgba=".9 .9 .9 1"/>
    <body name="pole" pos="0 0 1">
      <joint name="hinge" type="hinge" axis="0 1 0" damping="0.05"/>
      <geom type="capsule" fromto="0 0 0 0 0 -0.6" size="0.04" rgba=".2 .4 .8 1"/>
      <geom type="sphere" pos="0 0 -0.6" size="0.08" rgba=".8 .3 .2 1"/>
    </body>
  </worldbody>
  <actuator><motor joint="hinge" gear="1" ctrllimited="true" ctrlrange="-2 2"/></actuator>
</mujoco>
"""


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--seconds", type=float, default=4.0)
    p.add_argument("--target", type=float, default=1.2, help="target angle (rad)")
    p.add_argument("--no-render", action="store_true")
    args = p.parse_args()

    model = mujoco.MjModel.from_xml_string(XML)
    data = mujoco.MjData(model)
    renderer = None
    if not args.no_render:
        try:
            renderer = mujoco.Renderer(model, height=240, width=320)
        except Exception as e:  # no EGL/OSMesa available
            print(f"rendering disabled: {e}")
    run = Experiment("mujoco-demo", params=vars(args)) if Experiment else None
    frames = []
    steps = int(args.seconds / model.opt.timestep)
    for i in range(steps):
        err = args.target - data.qpos[0]
        data.ctrl[0] = 8.0 * err - 1.0 * data.qvel[0]
        mujoco.mj_step(model, data)
        if i % 20 == 0:
            if run:
                run.log({"step": i, "angle": float(data.qpos[0]), "error": float(err)}, step=i)
            if renderer is not None:
                renderer.update_scene(data)
                frames.append(renderer.render().copy())
    if frames:
        import imageio.v2 as imageio

        os.makedirs("outputs", exist_ok=True)
        imageio.mimsave("outputs/rollout.gif", frames, duration=0.1)
        print("wrote outputs/rollout.gif")
        if run:
            run.log_artifact("outputs/rollout.gif", kind="artifact")
    print(f"final angle {data.qpos[0]:.3f} rad (target {args.target})")
    if run:
        run.finish()


if __name__ == "__main__":
    main()
