from kernelstudio.providers import ColabProvider, KaggleProvider, detect_provider


def test_colab_reduced_mode_by_default():
    f = ColabProvider().features()
    assert not f["terminal"].enabled and not f["agents"].enabled
    assert "colab_paid_runtime=True" in f["terminal"].reason
    assert f["git"].enabled is not None and f["experiments"].enabled
    paid = ColabProvider(colab_paid_runtime=True).features()
    assert paid["terminal"].enabled and paid["agents"].enabled


def test_kaggle_detection_and_roots(monkeypatch):
    monkeypatch.setenv("KAGGLE_KERNEL_RUN_TYPE", "Interactive")
    p = detect_provider()
    assert isinstance(p, KaggleProvider)
    roots = {r.id: r for r in p.workspace_roots()}
    assert roots["working"].writable and roots["working"].path == "/kaggle/working"


def test_capability_report_is_honest():
    for name in ("kaggle", "colab", "jupyter"):
        c = detect_provider(name).capabilities()
        for key in ("transports", "terminal", "resources", "session_limits", "persistence", "restrictions", "known_incompatibilities", "validation"):
            assert key in c
        assert c["validation"]["status"] in ("untested", "partial", "validated")
        assert "only while no cell is running" not in " ".join(c["known_incompatibilities"])


def test_feature_overrides():
    f = detect_provider("jupyter", features={"terminal": False}).features()
    assert not f["terminal"].enabled and not f["agents"].enabled


def test_colab_opt_in_requires_boolean_true():
    for value in ("False", 1, [], None):
        assert not ColabProvider(colab_paid_runtime=value).features()["terminal"].enabled
