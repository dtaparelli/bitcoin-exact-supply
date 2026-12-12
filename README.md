# Bitcoin Exact Supply

Scan Bitcoin mainnet history against your own Bitcoin Core node, verify
height-by-height supply accounting, and explore the results in a local dashboard.

## Try the UI

Explore real mainnet history in the [hosted dashboard](https://bitcoin.taparelli.com.br/).

From the repository root with Node.js 24 or later, run:

```bash
npm run ui:demo
```

Open http://127.0.0.1:4173. The demo uses synthetic blocks and needs no Bitcoin
node, downloaded database, or npm dependencies.

## Scan real Bitcoin history

The scanner requires a fully synced, unpruned Bitcoin Core 28.x mainnet node with
a synced `coinstatsindex`. The default connection uses SSH and runs a Python 3
RPC bridge on the node. Configure [SSH and node access](docs/scanner.md) first.

```bash
cp .env.example .env
# Edit .env for your node, then scan a small range from genesis.
npm run scan -- --db data/trial.sqlite --end 99
npm run audit:history -- data/trial.sqlite
npm run ui -- data/trial.sqlite
```

Run `npm run scan` to build or resume `data/full-history.sqlite`. Each run targets
the node tip it first observes. Run `npm run ui` to open the default database.

## Code and contributor guides

| Area | Location | Guide |
| --- | --- | --- |
| Scanner | [`src/`](src/) | [Setup, flags, recovery, and database maintenance](docs/scanner.md) |
| UI | [`ui/`](ui/) | [Running the dashboard and reading the chart](docs/ui.md) |
| Accounting | [`src/bitcoin-node.js`](src/bitcoin-node.js) | [Verification, BIP30, and supply definitions](docs/accounting.md) |

Run `npm test` from the repository root with Node.js and local Python 3. The suite
uses synthetic chains in `fixtures/` and needs no network access. Maintenance
commands live in `scripts/`. Generated databases belong in the ignored `data/`
directory.

## License

[MIT](LICENSE)
