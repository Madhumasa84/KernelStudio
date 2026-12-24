try:
    from importlib.metadata import version as _v

    __version__ = _v("kernelstudio")
except Exception:  # running from a source checkout
    __version__ = "0.1.0rc2"
