# Rust CLI starter

Needs a Rust toolchain in the notebook. If `cargo` is missing, install it in
a terminal (this downloads from rustup.rs):

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal
source ~/.cargo/env
cargo run -- KernelStudio
cargo test
```
