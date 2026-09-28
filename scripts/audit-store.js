import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { statSync } from "node:fs";

if (process.argv.length < 3) throw new Error("Usage: npm run audit -- data/pilot-genesis.sqlite [more databases]");
const reports = [];
for (const path of process.argv.slice(2)) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("BEGIN");
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    const state = db.prepare("SELECT * FROM sync_state WHERE id=1").get();
    const rows = db.prepare(`SELECT b.height,b.hash,b.previous_hash,s.snapshot_json,
      s.utxo_count,s.complete_history,CAST(s.utxo_sats AS TEXT) AS utxo_sats,
      CAST(s.excluded_sats AS TEXT) AS excluded_sats
      FROM blocks b JOIN supply_snapshots s USING(height) ORDER BY b.height`).all();
    const blockCount = db.prepare("SELECT COUNT(*) AS n FROM blocks").get().n;
    assert.equal(rows.length, blockCount);
    assert.equal(rows.length, state.last_height === null ? 0 : state.last_height - state.start_height + 1);
    let last = null;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const s = JSON.parse(row.snapshot_json);
      assert.equal(row.height, state.start_height + i);
      assert.equal(s.height, row.height);
      assert.equal(s.hash, row.hash);
      assert.equal(s.source.hash, row.hash);
      assert.equal(s.utxoSupplySats, row.utxo_sats);
      assert.equal(s.cumulativeExcludedSats, row.excluded_sats);
      assert.equal(s.utxoCount, row.utxo_count);
      assert.equal(Number(s.completeHistory), row.complete_history);
      if (i > 0) assert.equal(row.previous_hash, rows[i - 1].hash);
      assert.equal(BigInt(s.utxoSupplySats) + BigInt(s.cumulativeExcludedSats), BigInt(s.scheduledSubsidySats));
      assert.equal(s.completeHistory, state.start_height === 0);
      if (s.completeHistory) {
        assert.equal(Object.values(s.bar).reduce((a, b) => a + BigInt(b), 0n), 2100000000000000n);
        assert.equal(Object.values(s.cumulativeExclusionBreakdown).reduce((a, b) => a + BigInt(b), 0n),
          BigInt(s.cumulativeExcludedSats));
      } else {
        for (const key of ["bar", "createdSupplySats", "cumulativeExclusionBreakdown", "cumulativeProvenImpossibleUtxoSats"]) {
          assert.equal(s[key], null);
        }
      }
      last = s;
    }
    assert.equal(rows.at(-1)?.hash ?? null, state.last_hash);
    const categories = db.prepare(`SELECT category,COUNT(*) AS outputs,SUM(value_sats) AS sats
      FROM classified_outputs GROUP BY category ORDER BY category`);
    categories.setReadBigInts(true);
    reports.push({ path, integrity: "ok", blocks: blockCount, snapshots: rows.length,
      startHeight: state.start_height, lastHeight: state.last_height, lastHash: state.last_hash,
      completeHistory: last?.completeHistory ?? false, lastUtxoSupplySats: last?.utxoSupplySats ?? null,
      lastCumulativeExcludedSats: last?.cumulativeExcludedSats ?? null,
      rangeExclusions: last?.rangeExclusions ?? null,
      classifiedOutputs: categories.all().map((row) => ({ category: row.category, outputs: Number(row.outputs), sats: row.sats.toString() })),
      databaseBytes: statSync(path).size,
    });
    db.exec("COMMIT");
  } finally { db.close(); }
}
console.log(JSON.stringify(reports, null, 2));
