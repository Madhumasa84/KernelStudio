import zipfile

from kernelstudio._studio import Studio


def test_headless_export_restore_excludes_credentials(tmp_path):
    root = tmp_path / "proj"
    (root / "src").mkdir(parents=True)
    (root / "src" / "train.py").write_text("print(1)\n")
    fake_token = "hf_" + "a" * 34
    (root / ".env").write_text(f"HF_TOKEN={fake_token}\n")
    (root / "keys.txt").write_text(f"{fake_token}\n")
    (root / "ckpt.pt").write_bytes(b"\0" * 100)
    s = Studio("jupyter", headless=True, root=str(root)).start()
    try:
        dry = s.export("out.zip", dry_run=True, quiet=True)
        assert sorted(dry["selected"]) == ["src/train.py"]
        r = s.export("out.zip", include_optional=["*.pt"], experiments=False, pip_freeze=False, quiet=True)
        names = zipfile.ZipFile(root / "out.zip").namelist()
        assert "files/src/train.py" in names and "files/ckpt.pt" in names
        assert not any(n.endswith(".env") or n.endswith("keys.txt") for n in names)
        assert r["files"] == 2
        res = s.restore("out.zip", "restored", quiet=True)
        assert res["written"] == 2
        assert (root / "restored" / "src" / "train.py").read_text() == "print(1)\n"
    finally:
        s.close()


def test_summary_scales_linearly():
    from kernelstudio._studio import _summarize
    class Selection(list):
        scans = 0
        def __iter__(self):
            self.scans += 1
            return super().__iter__()
    chosen = Selection(str(i) for i in range(100))
    files = [{"path": str(i), "status": "include", "size": 2} for i in range(101)]
    assert "100 files, 200 bytes" in _summarize({"files": files}, chosen)
    assert chosen.scans <= 1


def test_experiment_digest_checked_before_merge(tmp_path, monkeypatch):
    import json
    from kernelstudio import Experiment
    monkeypatch.setenv("KERNELSTUDIO_DATA_DIR", str(tmp_path / ".kernelstudio"))
    s = Studio("jupyter", headless=True, root=str(tmp_path)).start()
    try:
        with Experiment("source", capture_git=False) as run:
            run.log({"score": 1})
        s.export("ok.zip", pip_freeze=False, quiet=True)
        with zipfile.ZipFile(tmp_path / "ok.zip") as src, zipfile.ZipFile(tmp_path / "bad.zip", "w") as dst:
            for name in src.namelist():
                data = src.read(name)
                if name == "kernelstudio-manifest.json":
                    manifest = json.loads(data)
                    manifest["included"]["experiments"]["sha256"] = "0" * 64
                    data = json.dumps(manifest).encode()
                dst.writestr(name, data)
        res = s.restore("bad.zip", "restore", quiet=True)
        assert "checksum" in res["extras"]["experiments"].get("error", "")
    finally:
        s.close()


def test_launch_repo_reaches_the_frontend(monkeypatch, tmp_path):
    import pytest

    import kernelstudio
    from kernelstudio import _studio
    from kernelstudio.providers import JupyterProvider, Root
    monkeypatch.setattr(JupyterProvider, "workspace_roots", lambda self: [Root("ws", str(tmp_path), True, "Work")])
    monkeypatch.setenv("KERNELSTUDIO_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setattr("IPython.display.display", lambda w: None)
    monkeypatch.setattr(_studio, "_current", None)
    for bad in ("", "   ", 7, ["a/b"]):
        with pytest.raises(ValueError):
            kernelstudio.launch("jupyter", repo=bad)
    assert _studio._current is None
    s = kernelstudio.launch("jupyter", repo=" owner/name ")
    try:
        # The frontend asks before it clones; Python only names the repository.
        assert s.frontend_info()["repo"] == "owner/name"
        assert not (tmp_path / "name").exists()
        # A later launch without it does not offer the repository again.
        assert kernelstudio.launch("jupyter") is s
        assert "repo" not in s.frontend_info()
    finally:
        s.close()
