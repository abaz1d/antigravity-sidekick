# Contributing to Sidekick

Thank you for considering contributing to Sidekick!

## Prerequisites

- **Node.js 26+** (or [`mise`](https://mise.jdx.dev/) using the included `mise.toml`)
- **macOS** (optional): Xcode Command Line Tools (`xcode-select --install`) if modifying `src/macos/sidekick-vpn-menubar.swift`
- **Linux** (optional): `python3`, `make`, and a C/C++ compiler to build `node-pty`

## Setup & Verification

```bash
npm install
npm run build
npm test
```

- `npm run build` bundles the UI into `dist/app.html`, and the heavy viewers (Monaco with `vendor/vscode/assets.json.gz`, PDF, Word, Excel) into `dist/runtime/`.
- `npm test` runs the `node:test` suite with an in-memory secret store (`test/setup.mjs`) so it never touches your OS credential store. Set `SIDEKICK_TEST_REAL_KEYCHAIN=1` to run against the real OS credential store.
- `npm run bench` runs micro-benchmarks for sync, launch, and menu bar helper overhead (see `benchmark/README.md`).

## Pull Request Guidelines

- Keep changes focused and add or update unit tests in `test/` for bug fixes or new behavior.
- Never commit `.env` files, real credentials, internal hostnames/IPs, or personal local paths.
- Ensure `npm run build` and `npm test` pass across all tests before opening a pull request.
