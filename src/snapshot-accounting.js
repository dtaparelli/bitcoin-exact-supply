import { SCHEMA_VERSION, CLASSIFIER_VERSION, SUPPLY_CALCULATION_VERSION } from "./bitcoin-node.js";
export const CATEGORY_KEYS = ["genesisSats", "bip30Sats", "scriptsSats", "unclaimedRewardsSats"];
const sum = values => values.reduce((total, value) => total + BigInt(value), 0n);
export const same = (a,b,label) => { if (a !== b) throw new Error(`${label}: expected ${b}, received ${a}`); };
export function validateStoredBlock(block, state) {
  const s = block.historicalSupply;
  same(block.height, state.last_height === null ? state.start_height : state.last_height + 1, "Contiguous height");
  if (state.last_hash !== null) same(block.previousHash, state.last_hash, "Parent hash");
  same(block.schemaVersion, SCHEMA_VERSION, "Block schema version");
  same(block.classifierVersion, CLASSIFIER_VERSION, "Block classifier version");
  same(s.available, true, "Indexed supply available");
  same(s.calculationVersion, SUPPLY_CALCULATION_VERSION, "Calculation version");
  same(s.source.height, block.height, "Supply source height");
  same(s.source.hash, block.hash, "Supply source hash");
  if (!Array.isArray(block.classifiedOutputs) || !Array.isArray(block.spentOutpoints)
    || !Array.isArray(block.bip30Originals)) throw new Error("Output details are required for ingestion");
}
export function buildSnapshot(block, previous, state, trackedImpossible) {
  const s = block.historicalSupply;
  const rangeExclusions = Object.fromEntries(CATEGORY_KEYS.map((key) => [key,
    (BigInt(previous?.rangeExclusions[key] ?? "0") + BigInt(s.blockExclusions[key])).toString()]));
  const complete = state.start_height === 0;
  const utxo = BigInt(s.utxoSupplySats);
  if (trackedImpossible > utxo) throw new Error("Classified impossible value exceeds UTXO supply");
  same(utxo + BigInt(s.cumulativeExcludedSats), BigInt(s.scheduledSubsidySats), "Stored supply identity");
  if (previous) {
    same(BigInt(s.cumulativeExcludedSats) - BigInt(previous.cumulativeExcludedSats),
      sum(Object.values(s.blockExclusions)), "Stored exclusion delta");
    same(utxo - BigInt(previous.utxoSupplySats), BigInt(block.allowedSubsidySats)
      - sum(Object.values(s.blockExclusions)), "Stored UTXO value delta");
    same(s.utxoCount - previous.utxoCount, block.utxoCountDelta.actual, "Stored UTXO count delta");
  }
  let bar = null;
  let created = null;
  if (complete) {
    same(sum(Object.values(rangeExclusions)), BigInt(s.cumulativeExcludedSats), "Cumulative exclusion categories");
    created = BigInt(s.scheduledSubsidySats) - BigInt(rangeExclusions.unclaimedRewardsSats);
    bar = {
      utxoNotProvenImpossibleSats: (utxo - trackedImpossible).toString(),
      provenImpossibleUtxoSats: trackedImpossible.toString(),
      coreExcludedScriptsSats: rangeExclusions.scriptsSats,
      bip30OverwrittenSats: rangeExclusions.bip30Sats,
      genesisSats: rangeExclusions.genesisSats,
      futureScheduledSubsidySats: s.remainingScheduledSubsidySats,
      pastUnclaimedRewardsSats: rangeExclusions.unclaimedRewardsSats,
      subsidyRoundingGapSats: s.subsidyRoundingGapSats,
    };
    same(sum(Object.values(bar)), 2100000000000000n, "Full 21-million bar identity");
  }
  const snapshot = {
    ...s, height: block.height, hash: block.hash,
    completeHistory: complete, rangeStartHeight: state.start_height, rangeExclusions,
    rangeTrackedImpossibleUtxoSats: trackedImpossible.toString(),
    cumulativeExclusionBreakdown: complete ? rangeExclusions : null,
    cumulativeProvenImpossibleUtxoSats: complete ? trackedImpossible.toString() : null,
    createdSupplySats: created?.toString() ?? null, bar,
  };
  return snapshot;
}
