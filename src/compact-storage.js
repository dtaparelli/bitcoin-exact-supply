// Preserve the public SQL view while storing hashes/scripts as bytes and labels once.
export const compactSchema = `
CREATE TABLE output_rules (
 id INTEGER PRIMARY KEY, category TEXT NOT NULL, reason TEXT NOT NULL,
 classifier_version INTEGER NOT NULL, core_version INTEGER NOT NULL,
 UNIQUE(category,reason,classifier_version,core_version)
) STRICT;
CREATE TABLE output_data (
 txid BLOB NOT NULL CHECK(length(txid)=32), vout INTEGER NOT NULL,
 creation_height INTEGER NOT NULL REFERENCES blocks(height) ON DELETE CASCADE,
 value_sats INTEGER NOT NULL CHECK(value_sats>=0), script BLOB NOT NULL,
 rule_id INTEGER NOT NULL REFERENCES output_rules(id),
 spent_height INTEGER REFERENCES blocks(height), overwritten_height INTEGER REFERENCES blocks(height),
 PRIMARY KEY(creation_height,txid,vout),
 CHECK(spent_height IS NULL OR overwritten_height IS NULL)
) STRICT, WITHOUT ROWID;
CREATE VIEW classified_outputs AS SELECT lower(hex(o.txid)) AS txid,o.vout,b.hash AS creation_hash,
 o.creation_height,o.value_sats,lower(hex(o.script)) AS script_hex,
 r.category,r.reason,r.classifier_version,r.core_version,
 o.spent_height,s.hash AS spent_hash,o.overwritten_height,w.hash AS overwritten_hash
 FROM output_data o JOIN output_rules r ON r.id=o.rule_id JOIN blocks b ON b.height=o.creation_height
 LEFT JOIN blocks s ON s.height=o.spent_height LEFT JOIN blocks w ON w.height=o.overwritten_height;
CREATE TRIGGER classified_insert INSTEAD OF INSERT ON classified_outputs BEGIN
 SELECT CASE WHEN NEW.txid IS NULL OR length(NEW.txid)!=64 OR NEW.txid GLOB '*[^0-9a-f]*'
 OR NEW.script_hex IS NULL OR length(NEW.script_hex)%2!=0 OR NEW.script_hex GLOB '*[^0-9a-f]*'
 THEN RAISE(ABORT,'Invalid output hex') END;
 SELECT CASE WHEN NEW.creation_hash IS NOT (SELECT hash FROM blocks WHERE height=NEW.creation_height)
 THEN RAISE(ABORT,'Output creation hash mismatch') END;
 INSERT OR IGNORE INTO output_rules(category,reason,classifier_version,core_version)
 VALUES(NEW.category,NEW.reason,NEW.classifier_version,NEW.core_version);
 INSERT INTO output_data VALUES(unhex(NEW.txid),NEW.vout,NEW.creation_height,NEW.value_sats,unhex(NEW.script_hex),
 (SELECT id FROM output_rules WHERE category=NEW.category AND reason=NEW.reason
 AND classifier_version=NEW.classifier_version AND core_version=NEW.core_version),NEW.spent_height,NEW.overwritten_height);
END;
`;

export function compactDatabase(db) {
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (version === 2) return;
  if (version !== 1) throw new Error('Only schema v1 can be converted');
  db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
  try {
    db.exec(`ALTER TABLE classified_outputs RENAME TO legacy_outputs; ${compactSchema}
      INSERT INTO classified_outputs SELECT * FROM legacy_outputs;`);
    for (const [a,b] of [['legacy_outputs','classified_outputs'],['classified_outputs','legacy_outputs']]) {
      if (db.prepare(`SELECT * FROM ${a} EXCEPT SELECT * FROM ${b} LIMIT 1`).get()) {
        throw new Error('Output conversion did not preserve every field');
      }
    }
    db.exec('DROP TABLE legacy_outputs; PRAGMA user_version=2; COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
