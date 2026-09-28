import assert from "node:assert/strict";
const hash = h => (h+1).toString(16).padStart(64,"0");
const genesis=5000000000n;
const ceiling=2099999997690000n;
export function chainFixture(length = 8, edits = {}) {
  let excluded = 0n;
  let count = 0;
  const blocks = [];
  for (let h = 0; h < length; h++) {
    const edit = edits[h] ?? {};
    const script = edit.script ?? 0n;
    const unclaimed = edit.unclaimed ?? 0n;
    const bip30 = edit.overwrite ? genesis : 0n;
    const exclusions = { genesisSats: h === 0 ? genesis.toString() : "0", bip30Sats: bip30.toString(),
      scriptsSats: script.toString(), unclaimedRewardsSats: unclaimed.toString() };
    excluded += Object.values(exclusions).reduce((a, b) => a + BigInt(b), 0n);
    const delta = h === 0 || edit.overwrite ? 0 : 1;
    count += delta;
    const scheduled = BigInt(h + 1) * genesis;
    const out = (category, valueSats, vout = 0) => ({ txid: h.toString(16).padStart(64, "0"), vout, valueSats,
      scriptHex: category === "core-excluded" ? "6a" : "00", category, reason: "test-rule" });
    const classified = h === 0 ? [out("genesis", genesis.toString())] : [];
    if (script) classified.push(out("core-excluded", script.toString(), 1));
    if (edit.impossible) classified.push(out("proven-impossible-utxo", edit.impossible.toString()));
    const originals = edit.original ? [{ ...out("bip30-original", genesis.toString()), txid: "d".repeat(64) }] : [];
    const s = {
      available: true, calculationVersion: 1, source: { height: h, hash: hash(h), coreVersion: 280000 },
      utxoCount: count, utxoSupplySats: (scheduled - excluded).toString(), cumulativeExcludedSats: excluded.toString(),
      scheduledSubsidySats: scheduled.toString(), remainingScheduledSubsidySats: (ceiling - scheduled).toString(),
      subsidyRoundingGapSats: "2310000", blockExclusions: exclusions,
    };
    blocks.push({
      height: h, hash: hash(h), previousHash: h === 0 ? null : hash(h - 1), time: h, medianTime: h,
      schemaVersion: 2, classifierVersion: 1, transactionCount: 1, inputCountExCoinbase: 0,
      outputCountIncCoinbase: 1 + Number(script > 0n), feesSats: "0", allowedSubsidySats: genesis.toString(),
      actualCoinbaseOutputSats: (genesis - unclaimed).toString(), unclaimedRewardSats: unclaimed.toString(),
      inputValueExCoinbaseSats: "90071992547409931234", utxoCountDelta: { actual: delta }, historicalSupply: s,
      classifiedOutputs: classified, spentOutpoints: edit.spends ?? [], bip30Originals: originals,
      bip30Overwrites: edit.overwrite ? [{ txid: "d".repeat(64), vout: 0, creationHeight: edit.overwrite }] : [],
    });
  }
  const runner = async ([method, arg]) => {
    if (method === "getblockhash") return hash(Number(arg));
    if (method === "getblockchaininfo") return { chain: "main", blocks: 1000000, headers: 1000000, initialblockdownload: false };
    if (method === "getindexinfo") return { coinstatsindex: { synced: true, best_block_height: 1000000 } };
    throw new Error(`Unexpected ${method}`);
  };
  return { blocks, runner, reader: async (h, options) => {
    assert.equal(options.includeOutputDetails, true);
    return structuredClone(blocks[h]);
  } };
}
