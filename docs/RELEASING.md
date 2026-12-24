# Releasing

Nothing is published automatically. A release needs a maintainer to push a
tag, approve the PyPI deployment, and publish the draft GitHub release.

## Versioning

Semantic versioning. Before 1.0, minor versions may change the Python API.
The source of truth is `version` in `[workspace.package]` of `Cargo.toml`
(`0.1.0-rc.1`). maturin turns it into the Python version (`0.1.0rc1`).
`frontend/package.json` and the fallback in `python/kernelstudio/_version.py`
must match. `python scripts/check_version.py` checks this, and CI runs it.

The IPC protocol has its own version (`PROTOCOL_VERSION`, docs/PROTOCOL.md).
Bump it only for incompatible changes.

## One-time setup

1. **PyPI Trusted Publishing.** On pypi.org, add a pending publisher
   (Account → Publishing):
   * project `kernelstudio`;
   * the GitHub owner and repository;
   * workflow `release.yml`;
   * environment `pypi`.

   No API token is stored anywhere.
2. **GitHub environment.** Settings → Environments → `pypi`. Add required
   reviewers (maintainers). Optionally restrict deployments to `v*` tags.
3. **Repository URLs.** Replace `OWNER` in `pyproject.toml`
   (`[project.urls]`) with the real GitHub owner.
4. **Private vulnerability reporting.** Settings → Code security, so the
   process in SECURITY.md works.

## Checklist

1. All of CI is green on `main`.
2. Live validation for every platform the release advertises
   (COMPATIBILITY.md): run the feasibility notebook in a real session,
   attach the report and screenshots, and update the provider's
   `validation` entry. A platform without evidence stays "not validated".
3. Re-run `e2e/jupyter.mjs` against the wheel built from the release
   commit, and commit the evidence JSON and screenshots.
4. Run the benchmarks if runtime or frontend code changed, and update
   docs/PERFORMANCE.md.
5. Update `CHANGELOG.md`, the version (all three places), and
   RELEASE_READINESS.md.
6. Tag and push (maintainer):
   ```bash
   git tag -s v0.1.0-rc.1 -m "KernelStudio 0.1.0-rc.1"
   git push origin v0.1.0-rc.1
   ```
7. The `Release` workflow:
   * runs the full CI (including the no-compiler install tests);
   * builds x86_64 and aarch64 manylinux2014 wheels and the sdist;
   * writes CycloneDX SBOMs and `SHA256SUMS`;
   * creates build-provenance attestations;
   * opens a **draft** GitHub release;
   * then waits for approval of the `pypi` environment.
8. Check the draft: download a wheel, then
   ```bash
   sha256sum -c SHA256SUMS --ignore-missing
   gh attestation verify kernelstudio-*.whl --repo OWNER/kernelstudio
   ```
   Install it in a clean notebook.
9. Approve the `pypi` deployment, then publish the GitHub release.

## Yanking

If a release is broken, yank it on PyPI (it stays installable by exact
pin) and mark the GitHub release as such. Publish a fixed patch release.
Do not delete releases: their checksums and attestations are references.

## Reproducibility

* All dependencies are locked: `Cargo.lock`, `frontend/pnpm-lock.yaml`,
  `e2e/pnpm-lock.yaml`.
* The Rust toolchain is pinned (`rust-toolchain.toml`), and CI actions are
  pinned by commit SHA.
* Wheels are built by `PyO3/maturin-action` in its manylinux2014
  containers (cross-compiling for aarch64).

Bit-for-bit reproducibility of the wheels has not been verified. Provenance
attestations tie each artifact to the workflow run and commit that built it.
