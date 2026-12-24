"""Check the shipped Colab installer on a host with both cloud mounts."""

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


class NotebookInstallerTest(unittest.TestCase):
    def test_colab_with_kaggle_input(self):
        root = Path(__file__).resolve().parents[1]
        notebook = json.loads((root / "notebooks/feasibility_colab.ipynb").read_text())
        source = "".join(notebook["cells"][1]["source"])
        with tempfile.TemporaryDirectory() as tmp:
            mounts = Path(tmp)
            (mounts / "kaggle/input").mkdir(parents=True)
            (mounts / "content").mkdir()
            wheel = mounts / "content/kernelstudio-test.whl"
            wheel.touch()

            def mounted(path):
                return mounts / str(path).lstrip("/")

            # Stop before hashing or invoking pip. Only candidate selection is under test.
            with patch.dict(sys.modules, {"google.colab": object()}), patch.dict(
                os.environ, KERNELSTUDIO_WHEEL=""
            ), patch("pathlib.Path", mounted):
                scope = {}
                exec(source.split("expected =")[0], scope)
            self.assertEqual(scope["candidates"], [wheel])


if __name__ == "__main__":
    unittest.main()
