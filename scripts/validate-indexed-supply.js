// Explicit opt-in live validation; never run as part of the offline unit suite.
import assert from "node:assert/strict";
import { parseBlockHeight, readBlock, runBitcoinCli } from "../src/bitcoin-node.js";

const chain = await runBitcoinCli(["getblockchaininfo"]);
const heights = process.argv.length > 2 ? process.argv.slice(2).map(parseBlockHeight)
  : [0, 99, 91721, 91722, 91811, 91812, 91841, 91842, 91879, 91880, 91881, 501726, 840000, chain.blocks];
const started = Date.now();
for (const height of heights) {
  const block = await readBlock(height);
  const supply = block.historicalSupply;
  assert.equal(supply.available, true, supply.reason);
  assert.equal(BigInt(supply.utxoSupplySats) + BigInt(supply.cumulativeExcludedSats)
    + BigInt(supply.remainingScheduledSubsidySats) + BigInt(supply.subsidyRoundingGapSats),
  2_100_000_000_000_000n);
  console.log(JSON.stringify({
    height, hash: block.hash, utxoSupplySats: supply.utxoSupplySats,
    utxoCount: supply.utxoCount, bip30Adjustment: supply.bip30Adjustment,
    coreVersion: supply.source.coreVersion,
  }));
}
console.log(`PASS: ${heights.length} live heights in ${((Date.now() - started) / 1000).toFixed(1)}s`);
