# Repository instructions

- Run commands from the repository root. Use Node.js 24 or later and Python 3.
  Run `npm test` for the offline regression suite. Use `npm run ui:demo` to
  check dashboard changes without Bitcoin Core.
- Scanner code lives in `src/`. `src/scan-cli.js` is the scan entry point.
  The scanner writes SQLite history. `ui/server.js` opens history read-only
  and serves `ui/index.html`. Maintenance commands live in `scripts/`.
- Keep monetary accounting exact in integer satoshis. Preserve the checkpoint
  and storage-format guarantees in [the scanner guide](docs/scanner.md) when
  changing ingestion. Use the fixtures for accounting changes and document any
  changes to supported Core versions or accounting rules.
- Keep credentials, databases, and runtime logs out of Git. Use scratch
  databases for local validation.
