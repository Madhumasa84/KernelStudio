# Contributing

Thanks for helping. KernelStudio is small enough to understand in an
afternoon. Start with [ARCHITECTURE.md](ARCHITECTURE.md), then
[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) for setup and tests.

## Good first contributions

* **Platform validation.** Run `notebooks/feasibility_kaggle.ipynb` or
  `feasibility_colab.ipynb` in a real session and open an issue with the
  JSON report (remove anything private first). See [hosted CPU findings](docs/LIVE_VALIDATION_REPORT.md) for unresolved checks.
* **Agent adapters.** Support for another CLI coding agent is a table entry
  in `crates/ks-runtime/src/agents.rs` (`BUILTINS`: binary names, version flag,
  official install command, sign-in help).
* **Language modes** for the editor (`frontend/src/lib/editor.ts`).
* Documentation fixes, especially where the docs and the behavior disagree.

## Ground rules

* **Respect platform policies.** No changes that keep sessions alive
  artificially, bypass quotas or interface restrictions, or turn on
  features a provider disables.
* **No security regressions.** Paths go through workspace confinement.
  Destructive or remote operations need confirmation. Content is untrusted.
  Credentials are never read, stored or exported. SECURITY.md lists the
  invariants.
* **Claims need evidence.** Do not mark a platform as supported, a feature
  as working, or a speedup as real without a test, a benchmark or a
  recorded session. Screenshots must come from real sessions.
* **Keep the layers.** Systems work goes in Rust, notebook integration and
  Python-ecosystem adapters in Python, presentation in TypeScript. Do not
  add a server, a browser extension or a network listener.
* **Dependencies:** prefer none. New ones must have compatible licenses
  (`deny.toml`) and keep `cargo deny`, `pnpm audit` and `pip-audit` clean.
  Regenerate THIRD_PARTY_LICENSES.md
  (`python scripts/third_party_licenses.py`).

## Pull requests

1. Open an issue first for anything larger than a fix, so the approach can
   be agreed.
2. Keep changes focused, with tests: Rust integration tests in
   `crates/ks-runtime/tests`, Python tests in `python/tests`, frontend tests
   in `frontend/src/__tests__`, and a browser check in `e2e/jupyter.mjs`
   for UI flows.
3. Before pushing: `cargo fmt`, `cargo clippy -- -D warnings`,
   `cargo test`, `pytest`, `pnpm run typecheck && pnpm test`.
4. Update docs/PROTOCOL.md for protocol changes, and CHANGELOG.md for
   user-visible ones.

Contributions are accepted under the Apache-2.0 license (section 5 of the
license). Sign off your commits (`git commit -s`) to certify the
[Developer Certificate of Origin](https://developercertificate.org/).

## Security issues

Do not open a public issue. Use GitHub's private vulnerability reporting
(SECURITY.md).

## Conduct

Be kind and assume good faith. Maintainers may remove comments or block
accounts that harass others.
