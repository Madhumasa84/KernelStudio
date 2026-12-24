"""Small optional CPU simulation for the interactive Jupyter validation."""
import json
import os
import subprocess

os.environ.update(MUJOCO_GL="egl", LIBGL_ALWAYS_SOFTWARE="1", LP_NUM_THREADS="1")
import mujoco as mj
import numpy as np
from PIL import Image
from OpenGL.GL import glGetString, GL_RENDERER

model = mj.MjModel.from_xml_string("""
<mujoco><option timestep=".005"/><worldbody>
  <light pos="0 -1 3"/>
  <geom type="plane" size="3 3 .1" rgba=".16 .22 .32 1"/>
  <body pos="0 0 1.15">
    <joint type="hinge" axis="0 1 0" damping=".04"/>
    <geom type="capsule" fromto="0 0 0 0 0 -.85" size=".03" rgba=".9 .9 .8 1"/>
    <geom type="sphere" pos="0 0 -.85" size=".12" rgba=".96 .38 .1 1"/>
  </body>
</worldbody></mujoco>""")
data = mj.MjData(model)
data.qpos[0] = 1.05
camera = mj.MjvCamera()
mj.mjv_defaultCamera(camera)
camera.lookat[:] = [0, 0, .65]
camera.distance, camera.elevation, camera.azimuth = 2.5, -12, 90
states = []
with mj.Renderer(model, height=240, width=320) as renderer:
    with subprocess.Popen(["ffmpeg", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb24",
                           "-s", "320x240", "-r", "20", "-i", "-", "-c:v", "libvpx",
                           "-threads", "1", "-pix_fmt", "yuv420p", "pendulum.webm"], stdin=subprocess.PIPE) as enc:
        for i in range(80):
            mj.mj_step(model, data, nstep=10)
            states.append(float(data.qpos[0]))
            renderer.update_scene(data, camera=camera)
            frame = renderer.render()
            if not i:
                Image.fromarray(frame).save("pendulum.png")
                device = glGetString(GL_RENDERER).decode()
            enc.stdin.write(frame.tobytes())
    assert enc.returncode == 0 and np.ptp(states) > 1 and frame.std() > 5
print(json.dumps(dict(renderer=device, mujoco=mj.__version__, seconds=data.time, frames=len(states),
                      angle_min=min(states), angle_max=max(states))))
