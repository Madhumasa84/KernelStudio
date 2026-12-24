# Optional jupyter_server configuration for SELF-HOSTED Jupyter only.
#
# jupyter_server (2.x) leaves Nagle's algorithm on for kernel websockets, so
# a small message sent right after another (a terminal echo after the
# kernel's "busy" status) waits for the browser's delayed ACK, about 40 ms on
# Linux. Turning on TCP_NODELAY for kernel websockets removes that stall
# (measured: keystroke echo median ~60 ms -> ~27 ms on localhost; see
# bench/results/latency-2026-12-13.md).
#
# Use: copy into your Jupyter config directory as jupyter_server_config.py
# (or append to an existing one) and restart the server. This changes the
# Jupyter server, which KernelStudio otherwise never touches; hosted
# platforms (Kaggle, Colab) run their own servers and cannot use it.
from jupyter_server.services.kernels.websocket import KernelWebsocketHandler as _Handler

_open = _Handler.open


async def _open_nodelay(self, *args, **kwargs):
    self.set_nodelay(True)
    return await _open(self, *args, **kwargs)


_Handler.open = _open_nodelay
