# Exact Supply

Scan Bitcoin mainnet history against your own Bitcoin Core node and store verified,
height-by-height supply accounting in SQLite. The default lean dataset supports
exact historical queries without retaining every transaction or script.

## Requirements

- Node.js 25 or later on the scanning machine (uses built-in `node:sqlite`).
- OpenSSH on the scanning machine; macOS/Linux are the supported setup path.
- A fully synced, **unpruned Bitcoin Core 28.x mainnet** node with
  `coinstatsindex=1`, fully caught up. Other Core versions require revalidation.
- Python 3 on the node for the default RPC bridge, and locally for `npm test`.
- Key-authenticated SSH with the host key already verified. The configured remote
  account must be able to read Core's authentication cookie. If using a different
  OS account, the existing sudo policy must allow the noninteractive command.

There are no npm dependencies to install. RPC stays on the node's loopback
interface; no RPC password or cookie is copied into this project. The scanner
reads the node and writes only its local dataset. It does not configure Core.

## Set up your node connection

```bash
git clone https://github.com/dtaparelli/bitcoin-exact-supply.git
cd bitcoin-exact-supply
cp .env.example .env
```

Edit `.env` to match your node:

| Setting | Meaning | Default |
| --- | --- | --- |
| `BTC_SSH_TARGET` | SSH host alias or `user@host` | `your-node` |
| `BTC_REMOTE_USER` | OS account for the Python bridge via `sudo -n`; empty uses the SSH login account directly | `bitcoin` |
| `BTC_COOKIE_PATH` | Absolute cookie path **on the node** | `/var/lib/bitcoin/.cookie` |
| `BTC_RPC_PORT` | Core RPC port on remote `127.0.0.1` | `8332` |
| `BTC_CLI` | Remote bitcoin-cli executable/wrapper, only for CLI transport | `bitcoin-cli` |

Use `~/.ssh/config` for a custom SSH port, key, or proxy. For example, set
`BTC_SSH_TARGET=your-node` and define a `Host your-node` entry there. Confirm that
`ssh -o BatchMode=yes your-node true` succeeds before scanning. If you log in as
Core's OS account, set `BTC_REMOTE_USER=` and the appropriate cookie path, such
as `/home/bitcoin/.bitcoin/.cookie`.

The `.env` file is ignored by Git. Commands using `npm` do **not** automatically
load it; either export the variables in your shell or use `node --env-file=.env`
as shown below. Remote cookie paths do not expand `~`.

## Verify and start a full scan

```bash
npm test
# Optional small trial in its own database:
node --env-file=.env src/scan-cli.js --db data/trial.sqlite --end 99
npm run audit:history -- data/trial.sqlite
npm run history -- data/trial.sqlite 99

# Full history from genesis to the node's current tip:
node --env-file=.env src/scan-cli.js
```

The full scan creates `data/full-history.sqlite`. Repeat the same command to
resume from the committed checkpoint or extend to a newer tip. Do not run two
writers against the same database. No full-chain runtime or disk-size guarantee
has been established; plan for a long-running scan and monitor local free space.

To query or verify the resulting dataset:

```bash
npm run history -- data/full-history.sqlite 840000
npm run audit:history -- data/full-history.sqlite
node src/scan-cli.js --help
```

`npm start -- HEIGHT` reads an individual block via the **CLI transport**.
`npm run test:live` performs read-only boundary checks using that same transport;
these require remote `bitcoin-cli` to already have access to Core's configuration
and credentials. `BTC_REMOTE_USER`, `BTC_COOKIE_PATH`, and `BTC_RPC_PORT` apply
only to the RPC bridge. `BTC_CLI` can name a remote wrapper for a custom CLI setup.

## What `readBlock(height)` verifies

For each requested height it combines:

- `getblockhash` for canonical identity;
- `getblockstats` for Core's counts, fees, subsidy, values, and UTXO delta;
- `getblock <hash> 3` for decoded transactions, coinbase outputs, scripts, and
  every spent previous output;
- `gettxoutsetinfo none <hash> true` for the selected and previous block's
  indexed totals; and
- node/index readiness and Core-version RPCs for source metadata.

The function rejects the result if height, hash, transaction count,
input/output count, non-coinbase output value, prevout availability, or Core's
excluded-output count disagree across those sources.
It also checks indexed supply identities, per-block exclusion categories,
historical UTXO value/count deltas, and the canonical hash again after the read.
A detected reorganization or RPC/data error rejects the read.

All monetary fields exposed by `readBlock` are integer-satoshi strings. The RPC
parser preserves decimal source tokens so BTC output values are converted to
satoshis without JSON floating-point rounding.

Classifier version 1 recognizes only deliberately conservative cases:

- genesis coinbase outputs;
- the two canonical mainnet BIP30 overwrite events;
- scripts beginning with `OP_RETURN`;
- scripts larger than 10,000 bytes; and
- the visible script `OP_FALSE`, which evaluates unconditionally to false.

It does not call timelocks, immature outputs, dust, dormant coins, ordinary
cryptographic locks, or probable burn addresses provably unspendable.

## Historical supply (schema version 2)

With a ready index, `historicalSupply.available` is true and includes:

- `utxoSupplySats` and `utxoCount`: the historical figures at the selected height.
- `cumulativeExcludedSats`: cumulative genesis, BIP30, script, and unclaimed
  reward exclusions combined (includes rewards that were never claimed).
- `blockExclusions`: this block's genesis, BIP30, script, and unclaimed amounts.
- Scheduled subsidy, remaining subsidy, the exact ceiling, and rounding gap.
- `rawCore`: unadjusted indexed amounts, normalized to integer-satoshi strings.
- `bip30Adjustment`: explicit value/count corrections, with calculation version 1.
- `source`: height, hash, Core version, network, and observed index readiness.

The two original BIP30 coinbases count from creation until overwrite. The reader
adds 50 BTC at heights 91,722–91,811, 100 BTC at 91,812–91,841, and 50 BTC at
91,842–91,879 to Core 28's indexed total, subtracting the same amount from
cumulative exclusions. Counts are adjusted by one or two outputs. Canonical
event hashes are checked and the per-block losses occur at 91,842 and 91,880.
No correction applies outside these intervals. The correction preserves supply until the actual overwrite height.

This accounting is validated for **mainnet, Bitcoin Core 28.x**. Other networks
are rejected; other Core versions require revalidation before indexed accounting
is enabled. If the index is missing/building/behind, or the node is still syncing,
the reader returns explicit unavailable supply with a reason and null total.
It never falls back to an expensive full UTXO scan.

Core's RPC provides a cumulative exclusion total but only a **per-block** category
breakdown. `cumulativeExclusionBreakdown` remains null until the historical
importer accumulates categories. `cumulativeProvenImpossibleUtxoSats` also remains
null until exceptional outputs are tracked across history. Thus this reader
does not yet produce every segment of the final supply bar or a cumulative
created-supply figure. Per-block classifier values must not be used as cumulative
deductions.

## Lean historical dataset

Start or resume the full history from the project directory with:

```bash
node --env-file=.env src/scan-cli.js
```

Defaults: `--db data/full-history.sqlite --start 0 --batch 10 --storage lean`
with the RPC transport. The saved checkpoint determines where processing resumes;
`--start 0` identifies the database's origin and does not rescan committed blocks.
All flags can still be overridden.

When `--end` is omitted, the command waits for node readiness and captures its
current block height. It logs a `scan-target` event and stops at that fixed height,
retaining it across SSH reconnections. A later invocation captures the newer tip
and imports any remaining blocks. It does not follow newly arriving blocks during
the same run or treat RPC errors as completion. Specify `--end HEIGHT` to choose
a fixed endpoint yourself.

This is a historical dataset for exact block-height queries; live updates are
out of scope. To try a small genesis range in a separate file:

```bash
node --env-file=.env src/scan-cli.js --db data/my-history.sqlite --start 0 --end 99 --batch 10
npm run history -- data/my-history.sqlite 99
npm run audit:history -- data/my-history.sqlite
```

Each height stores its binary block hash, timestamps, Core version, indexed UTXO
count/value, exclusion total, cumulative category totals within the imported
range, and tracked impossible-UTXO value. Exact satoshi integers reconstruct the
eight bar layers on query. The schedule, future issuance and rounding gap follow
the versioned subsidy calculation; repeated JSON and per-output Core exclusions
are not persisted. The reader still performs its full validations before saving.

Only a range beginning at **height 0** can expose the complete category breakdown
and bar. Later-starting pilots retain exact indexed totals but label their
category sums as partial and return null for complete-history fields. Database
ranges are contiguous and cannot be spliced together.

Minimal working state retains positive-value proven-impossible outputs while
active and the two BIP30 originals until overwritten. Zero-valued outputs do not
change monetary layers; Core-excluded scripts are accounted in the totals without
an individual output ledger. Historical snapshots remain after working-state
entries are removed. Full scripts, transaction listings, raw Core JSON and input
lists are not retained for every block.

Educational details preserve genesis, the two BIP30 originals and their two
overwrite events, and up to the first 16 unclaimed-reward examples in the scan.
All unclaimed rewards remain in the totals even after that evidence limit.
These selected records retain raw accounting metadata for explanations. Changing
the classifier or investigating arbitrary omitted outputs can require reading
or rescanning the unpruned node.

Batches commit totals, working state, educational details and their checkpoint
atomically with WAL/full synchronization. Repeat a command to resume, or extend
`--end` to append a further historical range. `--max-batches 1` provides a small
checkpoint test. Ctrl-C discards the pending batch. A changed stored chain causes
a safe stop; lean mode does not support automatic reorg rollback. SSH/RPC connection failures automatically reopen the session and resume at the
last committed batch. There are up to seven reconnect attempts, each after a
180-second wait, including the first attempt after a disconnection. These waits
are additional to each attempt's connection/RPC timeout. If the seventh attempt
fails, the command exits with a nonzero status; rerunning still resumes safely.

The retry budget resets only after a new batch commits (or an already-completed
range is verified). Merely opening an SSH connection does not reset it, preventing
endless retries when a connection repeatedly opens and drops before progress.
Pending work is discarded and the stored tip is checked again after reconnecting.
Accounting errors, malformed responses and lean-mode chain changes stop rather
than triggering reconnects. Temporary node/index-not-ready responses and Core
startup error -28 also get seven retries with a 180-second wait each, on the
existing connection. The readiness budget resets only after a batch commits.
Concurrent startup errors share a wait; they do not consume separate attempts.
Readiness logs include `maxAttempts: 7`, `delayMs: 180000` and a countdown.
Connection and readiness retries use the same timing constants, with separate
budgets because recovering node readiness does not require a new SSH session. Ctrl-C/SIGTERM cancels active RPC work or a reconnect wait, preserves
the checkpoint and exits 130. Recovery waits print progress every 30 seconds.
`--max-batches`, committed-block counters and elapsed throughput cover the entire
command, including reconnections and downtime. Both RPC and CLI transports use
the supervisor; library callers can opt in with `scanWithRecovery`.

This remains a bounded historical scan, not a live synchronizer. Keep a database and its active WAL/SHM sidecars together when moving
it, or close the writer before copying.

The CLI defaults to `--transport rpc`: a compressed SSH connection runs a Python
helper on the node, sends batches to localhost RPC, and forwards the fields consumed
by the reader. Amounts remain exact and credentials stay on the node. Its read-method
whitelist uses the existing Bitcoin cookie; no node configuration is changed.
`--transport cli` retains the older bitcoin-cli path for comparison.

## Existing audit databases

The older evidence-rich format remains available with `--storage audit`. Use that
flag when resuming the original pilot files. It retains per-output scripts and
metadata and supports bounded automatic common-ancestor rollback. Lean and audit
formats reject each other's files; opening a file never silently converts it.
Library `scanRange` callers retain the audit default for compatibility and must
pass `storage: "lean"` explicitly.

Convert an audit database into a **new** lean file without contacting the node:

```bash
node scripts/copy-history.js data/pilot-genesis.sqlite data/my-lean-copy.sqlite
```

The converter reads a consistent source snapshot, replays the stored accounting
and relevant output lifetimes, compares every monetary field and bar at each
height, and audits the resulting file. The source is retained. A failed conversion
may leave a partial destination; use a new destination for another attempt.
The older audit-only binary compaction tool remains `scripts/compact-store.js`.

For audit-format files, use `npm run audit -- DATABASE`. For lean-format files,
use `npm run audit:history -- DATABASE`. Lean audits check integrity, foreign keys,
height continuity, checkpoint identity, monetary identities, category deltas,
active impossible value and selected event identities. Parent links are checked
during ingestion; the lean file does not retain each original parent-hash field.

## Supply UI

Run `node scripts/preview-ui.js` and open <http://127.0.0.1:4173>.
The single-page interface in `ui/index.html` reads `data/full-history.sqlite`
through a local, read-only server. Pass another lean database as the first
argument if needed. The database must contain a contiguous range from genesis.
No external assets or network services are needed. Stop the server with Ctrl-C.

Use the slider or enter a block height and select the magnifying glass to view a historical
snapshot. **Total Supply** is the sum of **Unspendable** and **Potentially
spendable** at the selected block. The bar and legend show how four categories
add up to the 21 million BTC reference:

- **Unspendable** includes the genesis block reward, `OP_RETURN` and oversized
  scripts, duplicate mining rewards (BIP30), and `OP_FALSE` outputs.
- **Potentially spendable** includes coins that may be spent if their spending
  conditions are met.
- **Future issuance** shows the maximum new BTC miners can claim after the
  selected block, with a breakdown by halving era.
- **Never issued** shows the gap due to past mining payout shortfalls and
  rounding at halvings. Its breakdown is **Unclaimed mining rewards** and
  **Halving rounding gap**.

Select a bar segment or its legend row to expand the same category. One category
opens at a time. Changing the block updates the totals and breakdowns, including
the BIP30 records, tracked `OP_FALSE` outputs, and unclaimed mining reward
history available at that height. Amounts are calculated in integer satoshis and
displayed in BTC. Small bar segments are widened to make them easier to select.

## Repository layout

- `src/`: reader, RPC bridge, resumable scanner, and storage/accounting modules.
- `scripts/`: query, audit, conversion, and live-validation commands.
- `test/` and `fixtures/`: offline regression tests and synthetic chain data.
- `data/`: generated local datasets, ignored by Git.
- `backup/`: local development archive, ignored by Git and absent from clones.

Tests and fixtures are retained so a fresh checkout can validate the accounting
without access to anyone else's node. Audit-format modules and conversion tools
remain because the supported scanner and regression suite depend on them.
