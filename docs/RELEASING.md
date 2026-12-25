# Releasing

Nothing is published automatically. A release needs a maintainer to push a
tag, approve the PyPI deployment, and publish the draft GitHub release.

## Versioning

Semantic versioning. Before 1.0, minor versions may change the Python API.
The source of truth is `version` in `[workspace.package]` of `Cargo.toml`
(`0.1.0-rc.2` at the time of this checklist). Maturin turns it into the Python
version (`0.1.0rc2`).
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
3. **Private vulnerability reporting.** Settings → Code security, so the
   process in SECURITY.md works.

## Checklist

1. All of CI is green on `main`.
2. Choose and document the supported platform modes. For Kaggle CPU, require
   the interactive terminal checks and busy-cell typing check to pass. For
   Colab CPU, validate the supported reduced mode; do not imply terminal or
   agent support there. A platform without live evidence stays experimental.
3. Re-run `e2e/jupyter.mjs` against the wheel built from the release
   commit, and commit the evidence JSON and screenshots.
4. Run the benchmarks if runtime or frontend code changed, and update
   docs/PERFORMANCE.md.
5. Update `CHANGELOG.md`, the version (all three places), and
   RELEASE_READINESS.md.
6. Tag and push (maintainer), using the version selected for this release:
   ```bash
   VERSION=<version-from-Cargo.toml>
   TAG="v${VERSION}"
   git tag -s "$TAG" -m "KernelStudio ${VERSION}"
   git push origin "$TAG"
   ```
7. The `Release` workflow:
   * runs the full CI (including the no-compiler install tests);
   * builds x86_64 and aarch64 manylinux2014 wheels and the sdist;
   * writes CycloneDX SBOMs and `SHA256SUMS`;
   * creates build-provenance attestations;
   * opens a **draft** GitHub release;
   * waits for the required `pypi` environment approval before running the
     hosted-evidence check and PyPI upload.
8. Download the exact x86_64 wheel from the draft and run the hosted quickstarts
   in live Kaggle and Colab CPU sessions, following
   [MANUAL_VALIDATION.md](../MANUAL_VALIDATION.md). The release gate requires:
   * at least 100 widget round trips, p95 at most 500 ms and max at most 2,000 ms;
   * Kaggle typing echo and fast typing without loss, plus input during a busy
     cell before that cell finishes;
   * Colab's reduced-mode checks, with its terminal remaining disabled by policy;
   * two sanitized reports whose version and wheel SHA-256 match the exact
     release assets. Do not include credentials, terminal contents with secrets,
     or screenshots containing sign-in material.

   Upload the reports to the draft under these exact names before approving
   PyPI:
   ```bash
   gh release upload "$TAG" kernelstudio-quickstart-kaggle.json kernelstudio-quickstart-colab.json \
     --repo Madhumasa84/KernelStudio
   ```

   The `pypi` job downloads the draft assets and fails closed unless both
   reports meet the criteria, match the release wheel, and the PyPI artifact
   is byte-for-byte the same wheel. If a report is absent or fails, do not
   approve publishing; fix the issue, rebuild and validate a new version.
9. Verify checksums and provenance:
   ```bash
   sha256sum -c SHA256SUMS --ignore-missing
   gh attestation verify kernelstudio-*.whl --repo Madhumasa84/KernelStudio
   ```
   Install it in a clean notebook. Only after the evidence gate and this review
   pass, approve the `pypi` deployment, then publish the GitHub release.

## Preview builds

A preview lets people try a branch before a release exists. It is a GitHub
pre-release, never a PyPI upload, and it makes no claim about Kaggle or
Colab.

1. On GitHub: **Actions → Release → Run workflow**, and choose the branch.
2. The workflow runs the full CI for that commit with the pinned JupyterLab
   and ipykernel versions (browser tests included), then writes the SBOMs,
   `SHA256SUMS` and build-provenance attestations as for a release.
3. It publishes the files as a pre-release tagged
   `preview-<version>-<commit>`, for example `preview-0.1.0rc2-3ad93b6`. The
   release notes carry the install command for each wheel. The `pypi` job
   does not run.

Every preview of one version carries the same version number, so the
install command uses `--force-reinstall`. Running the workflow twice for
one commit fails at the last step, because the tag already exists. Delete a
preview that should no longer be used: nothing else refers to it.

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
