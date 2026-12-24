from kernelstudio import feasibility
from kernelstudio._studio import Studio


def test_feasibility_checks_pass_headless_and_clean_up(ws):
    studio = Studio("jupyter", headless=True, root=str(ws / "work"))
    report = feasibility.run(studio)
    assert feasibility.close(studio, report)["status"] == "passed"
    assert report["summary"]["passed"] == len([c for c in report["checks"].values() if c["status"] == "passed"])
    failed = {k: c["detail"] for k, c in report["checks"].items() if c["status"] == "failed"}
    assert not failed, failed
    assert report["checks"]["frontend_transport"]["status"] == "skipped"
    assert report["checks"]["terminal"]["detail"]["pty"] is True
    assert report["checks"]["export_excludes_credentials"]["detail"][".env"] in ("blocked", "secret")
    # Nothing left behind except KernelStudio's own data directory.
    assert sorted(p.name for p in (ws / "work").iterdir()) == [".kernelstudio"]
    text = feasibility.summary(report)
    assert "0 failed" in text


def test_network_probe_reports_unreachable_index(ws, monkeypatch):
    studio = Studio("jupyter", headless=True, root=str(ws / "work"))
    monkeypatch.setattr("kernelstudio.providers.base._internet", lambda: False)
    report = feasibility.run(studio, network=True, close=True)
    assert report["checks"]["network"]["status"] == "failed"
    assert "pypi.org" in report["checks"]["network"]["detail"]["error"]
    assert report["checks"]["close_and_cleanup"]["status"] == "passed"


def test_network_probe_records_reachable_index(ws, monkeypatch):
    studio = Studio("jupyter", headless=True, root=str(ws / "work"))
    monkeypatch.setattr("kernelstudio.providers.base._internet", lambda: True)
    report = feasibility.run(studio, network=True, close=True)
    assert report["checks"]["network"]["status"] == "passed"
    assert report["checks"]["network"]["detail"] == {"internet": True}


def test_handshake_without_browser_receipt_is_not_a_pass(ws, monkeypatch):
    studio = Studio("jupyter", headless=True, root=str(ws / "work"))
    monkeypatch.setattr(studio, "frontend_status", lambda: {
        "displayed": True, "connected": True, "from_frontend": 6,
        "batches_to_frontend": 15, "confirmed": False,
    })
    report = feasibility.run(studio, close=True)
    assert report["checks"]["frontend_transport"]["status"] == "failed"
