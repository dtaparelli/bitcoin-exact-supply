# Supply accounting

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

See [lean storage and scan behavior](scanner.md#lean-storage-and-scan-behavior) for how the scanner builds complete historical snapshots.
