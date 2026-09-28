import test from "node:test";
import assert from "node:assert/strict";
import { readBlock, scheduledSupplySats } from "../src/bitcoin-node.js";

import { fixture, hashAt, btc } from "../fixtures/indexed-chain.js";

test("mainnet subsidy schedule is exact at halvings and its ceiling", () => {
  assert.equal(scheduledSupplySats(0), 5000000000n);
  assert.equal(scheduledSupplySats(209999), 1050000000000000n);
  assert.equal(scheduledSupplySats(210000), 1050002500000000n);
  assert.equal(scheduledSupplySats(839999), 1968750000000000n);
  assert.equal(scheduledSupplySats(840000), 1968750312500000n);
  assert.equal(scheduledSupplySats(6930000), 2099999997690000n);
});

// Fixed expectations from independent creation/overwrite event timing.
for (const [height, adjustment, bip30Loss, historicalUtxo] of [
  [91721, 0, 0, "458605000000000"],
  [91722, 50, 0, "458610000000000"],
  [91811, 50, 0, "459055000000000"],
  [91812, 100, 0, "459060000000000"],
  [91841, 100, 0, "459205000000000"],
  [91842, 50, 50, "459205000000000"],
  [91879, 50, 0, "459390000000000"],
  [91880, 0, 50, "459390000000000"],
  [91881, 0, 0, "459395000000000"],
]) {
  test(`historical BIP30 value/count and exclusion timing at ${height}`, async () => {
    const f = fixture(height);
    const original = structuredClone(f.current);
    const { historicalSupply: s, schemaVersion } = await readBlock(height, { runner: f.runner });
    assert.equal(schemaVersion, 2);
    assert.equal(s.available, true);
    assert.equal(s.utxoSupplySats, historicalUtxo);
    assert.equal(s.bip30Adjustment.utxoSupplySats, String(BigInt(adjustment) * 100000000n));
    assert.equal(s.utxoCount - s.rawCore.utxoCount, adjustment / 50);
    assert.equal(s.blockExclusions.bip30Sats, String(BigInt(bip30Loss) * 100000000n));
    assert.equal(s.rawCore.blockExclusions.bip30Sats, f.isCreation ? "5000000000" : "0");
    assert.deepEqual(f.current, original, "raw RPC response must remain unchanged");
    assert.equal(s.source.coreVersion, 280000);
  });
}

test("indexed genesis excludes 50 BTC and retains zero UTXOs", async () => {
  const { historicalSupply: s } = await readBlock(0, { runner: fixture(0).runner });
  assert.equal(s.utxoSupplySats, "0");
  assert.equal(s.utxoCount, 0);
  assert.equal(s.blockExclusions.genesisSats, "5000000000");
  assert.equal(s.cumulativeExcludedSats, "5000000000");
});

test("BIP30 originals retain output details without being classified as already lost", async () => {
  for (const height of [91722, 91812]) {
    const result = await readBlock(height, { runner: fixture(height).runner, includeOutputDetails: true });
    assert.equal(result.bip30Originals.length, 1);
    assert.equal(result.bip30Originals[0].valueSats, "5000000000");
    assert.equal(result.bip30Originals[0].scriptHex, "51");
    assert.equal(result.classifiedOutputs.length, 0);
    assert.equal(result.blockClassifications.bip30Overwritten.valueSats, "0");
  }
});

test("underclaimed rewards and valued OP_RETURN coinbase outputs reconcile", async () => {
  const f = fixture(840000, { unclaimed: 123n, scriptValue: 1n });
  const { historicalSupply: s } = await readBlock(840000, { runner: f.runner });
  assert.equal(s.blockExclusions.unclaimedRewardsSats, "123");
  assert.equal(s.blockExclusions.scriptsSats, "1");
  assert.equal(s.blockExcludedSats, "124");
  assert.equal(s.subsidyRoundingGapSats, "2310000");
  assert.equal(BigInt(s.utxoSupplySats) + BigInt(s.cumulativeExcludedSats)
    + BigInt(s.remainingScheduledSubsidySats) + BigInt(s.subsidyRoundingGapSats), 2100000000000000n);
  assert.equal(s.cumulativeExclusionBreakdown, null);
});

test("a fully unclaimed reward leaves UTXO value unchanged", async () => {
  const f = fixture(501726, { unclaimed: 1250000000n });
  const { historicalSupply: s } = await readBlock(501726, { runner: f.runner });
  assert.equal(s.utxoSupplySats, s.rawCore.utxoSupplySats);
  assert.equal(s.utxoSupplySats, String(BigInt(scheduledSupplySats(501725)) - 15000000000n));
});

test("impossible scripts retained by Core are not deducted from UTXO totals", async () => {
  const result = await readBlock(840000, { runner: fixture(840000, { impossible: true }).runner });
  assert.equal(result.blockClassifications.provenImpossibleUtxo.valueSats, "312500000");
  assert.equal(result.historicalSupply.blockExcludedSats, "0");
  assert.equal(result.historicalSupply.cumulativeProvenImpossibleUtxoSats, null);
});

for (const [name, mutate, reason] of [
  ["missing index", (f) => { delete f.indexes.coinstatsindex; }, "coinstatsindex-required"],
  ["building index", (f) => { f.indexes.coinstatsindex.synced = false; }, "coinstatsindex-not-ready"],
  ["index behind target", (f) => { f.indexes.coinstatsindex.best_block_height = 839999; }, "coinstatsindex-not-ready"],
  ["initial download", (f) => { f.chain.initialblockdownload = true; }, "node-not-ready"],
]) {
  test(`${name} returns explicit unavailable supply without scanning chainstate`, async () => {
    const f = fixture(840000); mutate(f);
    const { historicalSupply: s } = await readBlock(840000, { runner: f.runner });
    assert.equal(s.available, false);
    assert.equal(s.reason, reason);
    assert.equal(s.utxoSupplySats, null);
    assert.equal(f.calls.some(([method]) => method === "gettxoutsetinfo"), false);
  });
}

for (const [name, mutate, error] of [
  ["wrong network", (f) => { f.chain.chain = "test"; }, /mainnet only/],
  ["wrong indexed height", (f) => { f.current.height--; }, /indexed height/],
  ["wrong indexed hash", (f) => { f.current.bestblock = "other"; }, /indexed hash/],
  ["wrong previous hash", (f) => { f.previous.bestblock = "other"; }, /indexed hash/],
  ["one satoshi supply error", (f) => { f.current.total_amount = btc(scheduledSupplySats(840000) - 15000000000n + 1n); }, /cumulative supply/],
  ["wrong output count", (f) => { f.current.txouts++; }, /count delta/],
  ["missing category", (f) => { delete f.current.block_info.unspendables.scripts; }, /Invalid BTC amount/],
  ["negative category", (f) => { f.current.block_info.unspendables.scripts = "-0.00000001"; }, /Negative indexed/],
  ["unexpected BIP30 loss", (f) => {
    f.current.block_info.unspendables.bip30 = "1.00000000";
    f.current.block_info.unspendable = "1.00000000";
  }, /BIP30 creation attribution/],
  ["balanced but wrong category", (f) => {
    f.current.block_info.unspendables.scripts = "0.00000001";
    f.current.block_info.unspendable = "0.00000001";
  }, /indexed scriptsSats/],
  ["balanced but wrong previous supply", (f) => {
    f.previous.total_amount = btc(scheduledSupplySats(839999) - 15000000001n);
    f.previous.total_unspendable_amount = "150.00000001";
  }, /historical exclusion delta/],
]) {
  test(`rejects ${name}`, async () => {
    const f = fixture(840000); mutate(f);
    await assert.rejects(readBlock(840000, { runner: f.runner }), error);
  });
}

test("rejects noncanonical BIP30 anchors", async () => {
  const f = fixture(91722);
  const runner = (args) => args[0] === "getblockhash" && args[1] === "91880"
    ? "wrong" : f.runner(args);
  await assert.rejects(readBlock(91722, { runner }), /BIP30 canonical anchor/);
});

test("rejects a reorganization during the read", async () => {
  const f = fixture(840000);
  let reads = 0;
  const runner = (args) => args[0] === "getblockhash" && ++reads === 2
    ? "new-canonical-hash" : f.runner(args);
  await assert.rejects(readBlock(840000, { runner }), /possible reorganization/);
});

test("RPC failures propagate rather than becoming missing supply", async () => {
  const f = fixture(840000);
  const runner = (args) => {
    if (args[0] === "gettxoutsetinfo") throw new Error("RPC disconnected");
    return f.runner(args);
  };
  await assert.rejects(readBlock(840000, { runner }), /RPC disconnected/);
});

test("requires revalidation before applying accounting to a newer Core version", async () => {
  const f = fixture(840000);
  const runner = (args) => args[0] === "getnetworkinfo" ? { version: 300000 } : f.runner(args);
  await assert.rejects(readBlock(840000, { runner }), /Bitcoin Core 28.x only/);
});
