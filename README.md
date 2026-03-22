# Tauri + React + Typescript

This template should help get you started developing with Tauri, React and Typescript in Vite.

## Recommended IDE Setup

- [VS Code](https://code.visualstudio.com/) + [Tauri](https://marketplace.visualstudio.com/items?itemName=tauri-apps.tauri-vscode) + [rust-analyzer](https://marketplace.visualstudio.com/items?itemName=rust-lang.rust-analyzer)

## Profiling (Linux, samply + Firefox Profiler)

Install [samply](https://github.com/mstange/samply) (the profiler CLI; not a Rust `dev-dependency`):

```bash
cargo install samply --locked --version 0.13.1
```

Ensure the kernel allows user profiling (until reboot):

```bash
echo -1 | sudo tee /proc/sys/kernel/perf_event_paranoid
```

To persist across reboots:

```bash
echo 'kernel.perf_event_paranoid=-1' | sudo tee /etc/sysctl.d/99-perf.conf
sudo sysctl --system
```

**Release-style profiling** (optimized binary, debug symbols, good for reproducing real slowness): from the repo root run `./scripts/profile.sh`. It builds with the `profiling` Cargo profile (`debug = true`, inherits release optimizations, `strip = false`) and runs `samply record` on `src-tauri/target/profiling/betterbridge`. When you close the app, Firefox Profiler opens automatically — move that tab to a second monitor so you can keep working on the primary display.

**Dev profiling** (noisier, faster iteration): `./scripts/profile-dev.sh` runs `cargo tauri dev` (or `bun run tauri dev` if the Cargo `tauri` subcommand is not installed) and attaches `samply record --pid` to the running `betterbridge` process.

In Firefox Profiler, the flamegraph highlights hot functions; the timeline shows when time was spent relative to what you were doing (e.g. folder open, thumbnail load).

**Stack traces on Linux:** `.cargo/config.toml` sets `-C force-frame-pointers=yes` for common Linux targets so perf can unwind stacks reliably on stable Cargo. The `profiling` profile in `src-tauri/Cargo.toml` keeps full debug info and does not strip symbols so samply can resolve Rust frames. (Per-profile `rustflags` in `[profile.profiling]` requires Cargo nightly and the unstable `profile-rustflags` feature; the target-level rustflags are the stable equivalent.)
