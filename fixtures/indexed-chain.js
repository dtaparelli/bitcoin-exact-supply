import assert from "node:assert/strict";
import { scheduledSupplySats } from "../src/bitcoin-node.js";
const anchors = new Map([
  [0, "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f"],
  [91722, "00000000000271a2dc26e7667f8419f2e15416dc6955e5a6c6cdf3f2574dd08e"],
  [91812, "00000000000af0aed4792b1acee3d966af36cf5def14935db8de83d6f9306f2f"],
  [91842, "00000000000a4d0a398161ffc163c503763b1f4360639393e0e4c8e300e0caec"],
  [91880, "00000000000743f190a18c5577a3c2d2a1f610ae9601ac046a38084ccb7cd721"],
]);
export const hashAt = (height) => anchors.get(height) ?? height.toString(16).padStart(64, "0");
export const btc = (sats) => `${sats / 100000000n}.${(sats % 100000000n).toString().padStart(8, "0")}`;

// Synthetic chain fixtures retain the real BIP30 identities and Core's observed
// early-exclusion convention. Extra scenarios cover valued excluded coinbases.
export function fixture(height, { unclaimed = 0n, scriptValue = 0n, impossible = false } = {}) {
  const subsidy = height < 210000 ? 5000000000n
    : 5000000000n >> BigInt(Math.floor(height / 210000));
  const hash = hashAt(height);
  const isOverwrite = height === 91842 || height === 91880;
  const isCreation = height === 91722 || height === 91812;
  const rawBip30Count = (h) => Number(h >= 91722) + Number(h >= 91812);
  const rawExcluded = (h) => h < 0 ? 0n : 5000000000n * BigInt(1 + rawBip30Count(h));
  const previousExcluded = rawExcluded(height - 1);
  const currentExcluded = rawExcluded(height) + unclaimed + scriptValue;
  const scriptOutput = scriptValue > 0n;
  const output = { n: 0, value: btc(subsidy - unclaimed - scriptValue), scriptPubKey: { hex: impossible ? "00" : "51" } };
  const block = {
    height, hash, time: 1231006505, mediantime: 1231006505,
    ...(height === 0 ? {} : { previousblockhash: hashAt(height - 1) }),
    tx: [{ txid: "coinbase", vin: [{ coinbase: "03" }], vout: [output,
      ...(scriptOutput ? [{ n: 1, value: btc(scriptValue), scriptPubKey: { hex: "6a" } }] : [])] }],
  };
  if (height === 91722 || height === 91880) block.tx[0].txid = "e3bf3d07d4b0375638d5f1db5255fe07ba2c4cb067cd81b84ee974b6585fb468";
  if (height === 91812 || height === 91842) block.tx[0].txid = "d5d27987d2a3dfc724e359870c6644b40e497bdc0589a033220fe15429d88599";
  const stats = {
    height, blockhash: hash, txs: 1, ins: 0, outs: scriptOutput ? 2 : 1,
    total_out: 0, totalfee: 0, subsidy: Number(subsidy),
    utxo_increase: scriptOutput ? 2 : 1,
    utxo_increase_actual: height === 0 || isOverwrite ? 0 : 1,
  };
  const snapshot = (h, excluded, current) => ({
    height: h, bestblock: hashAt(h),
    txouts: h - rawBip30Count(h),
    total_amount: btc(scheduledSupplySats(h) - excluded),
    total_unspendable_amount: btc(excluded),
    block_info: {
      unspendable: btc(current ? currentExcluded - previousExcluded
        : (h === 0 || h === 91722 || h === 91812 ? 5000000000n : 0n)),
      unspendables: {
        genesis_block: h === 0 ? "50.00000000" : "0.00000000",
        bip30: h === 91722 || h === 91812 ? "50.00000000" : "0.00000000",
        scripts: current ? btc(scriptValue) : "0.00000000",
        unclaimed_rewards: current ? btc(unclaimed) : "0.00000000",
      },
    },
  });
  const current = snapshot(height, currentExcluded, true);
  const previous = height === 0 ? null : snapshot(height - 1, previousExcluded, false);
  const chain = { chain: "main", blocks: 1000000, headers: 1000000, initialblockdownload: false };
  const indexes = { coinstatsindex: { synced: true, best_block_height: 1000000 } };
  const calls = [];
  const runner = async (args) => {
    calls.push(args);
    const [method, arg] = args;
    if (method === "getblockhash") return hashAt(Number(arg));
    if (method === "getblockstats") { assert.equal(arg, hash); return stats; }
    if (method === "getblock") return block;
    if (method === "getblockchaininfo") return chain;
    if (method === "getindexinfo") return indexes;
    if (method === "getnetworkinfo") return { version: 280000 };
    if (method === "gettxoutsetinfo") {
      assert.equal(arg, "none");
      assert.equal(args[3], "true");
      if (args[2] === hash) return current;
      assert.equal(args[2], block.previousblockhash);
      return previous;
    }
    throw new Error(`Unexpected RPC ${method}`);
  };
  return { runner, current, previous, chain, indexes, calls, stats, block, isCreation };
}
