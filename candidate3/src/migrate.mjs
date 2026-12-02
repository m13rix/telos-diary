import { now } from "./util.mjs";

/**
 * Local migrations. Every migration runs at most once and is recorded.
 *
 * 1 = the stage-1 schema, written with CREATE TABLE IF NOT EXISTS so an existing stage-1 database
 *     (which has no schema_migrations table) passes through it untouched.
 * 2 = the additive stage-2 tables and columns. Nothing is dropped, nothing is rewritten.
 *
 * The manual slice keeps working on a stage-1 file: sessions, cells and homework rows are read by
 * the same code before and after the upgrade.
 */

const STAGE1 = `
CREATE TABLE IF NOT EXISTS classes(
  id   TEXT PRIMARY KEY,
  name TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS codes(
  code_hash TEXT PRIMARY KEY,
  class_id  TEXT NOT NULL REFERENCES classes(id),
  subject   TEXT NOT NULL,
  group_key TEXT NOT NULL,
  label     TEXT NOT NULL,
  revoked   INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS participants(
  id         TEXT PRIMARY KEY,
  class_id   TEXT NOT NULL REFERENCES classes(id),
  name       TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE TABLE IF NOT EXISTS memberships(
  participant_id TEXT NOT NULL REFERENCES participants(id),
  subject        TEXT NOT NULL,
  group_key      TEXT NOT NULL,
  PRIMARY KEY(participant_id, subject)
);
CREATE TABLE IF NOT EXISTS lessons(
  id         TEXT PRIMARY KEY,
  class_id   TEXT NOT NULL REFERENCES classes(id),
  date       TEXT NOT NULL,
  slot       INTEGER NOT NULL,
  start_time TEXT NOT NULL,
  subject    TEXT NOT NULL,
  group_key  TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS cells(
  id        TEXT PRIMARY KEY,
  class_id  TEXT NOT NULL REFERENCES classes(id),
  lesson_id TEXT NOT NULL UNIQUE REFERENCES lessons(id)
);
CREATE TABLE IF NOT EXISTS ops(
  seq            INTEGER PRIMARY KEY AUTOINCREMENT,
  op_key         TEXT NOT NULL,
  cell_id        TEXT NOT NULL REFERENCES cells(id),
  participant_id TEXT NOT NULL REFERENCES participants(id),
  kind           TEXT NOT NULL,
  text           TEXT,
  contradicts    TEXT,
  targets        TEXT,
  target_seq     INTEGER,
  at             INTEGER NOT NULL,
  UNIQUE(participant_id, op_key)
);
CREATE INDEX IF NOT EXISTS ops_cell ON ops(cell_id, seq);
CREATE INDEX IF NOT EXISTS ops_rate ON ops(participant_id, at);
CREATE INDEX IF NOT EXISTS lessons_date ON lessons(class_id, date, slot);
`;

const STAGE2 = `
-- One append-only journal for every statement about the *timetable* and about *official data*.
-- Homework statements stay in \`ops\` (the frozen stage-1 contract); they are not migrated.
--
--   claim    a root version of a lesson lineage (creates the occurrence)
--   amend    a full-state successor version of one or more live heads (edit, move, cancel, merge)
--   retract  withdraw any statement, including a retract (targets = JSON array of seqs)
--   pattern  an explicit recurring template; its generated claims carry its pattern_id
--   anchor   a human decision: "this official item is that occurrence" (monument over measurement)
--   keymap   a source-native lesson id bound to a lineage, minted once and retractable
--   mapping  a declared alias: source subject/group name -> class subject/group key
--   witness  an account's observation of its own official diary for a set of dates
CREATE TABLE IF NOT EXISTS journal(
  seq            INTEGER PRIMARY KEY AUTOINCREMENT,
  class_id       TEXT NOT NULL REFERENCES classes(id),
  kind           TEXT NOT NULL,
  lineage_id     TEXT,
  targets        TEXT,
  payload        TEXT NOT NULL,
  participant_id TEXT NOT NULL REFERENCES participants(id),
  at             INTEGER NOT NULL,
  op_key         TEXT NOT NULL,
  UNIQUE(participant_id, op_key)
);
CREATE INDEX IF NOT EXISTS journal_class ON journal(class_id, seq);
CREATE INDEX IF NOT EXISTS journal_lineage ON journal(lineage_id, seq);

-- The assertions of one witness. Never updated; they stop counting when their witness is retracted.
CREATE TABLE IF NOT EXISTS witness_items(
  journal_seq    INTEGER NOT NULL REFERENCES journal(seq),
  item_key       TEXT NOT NULL,
  date           TEXT NOT NULL,
  slot           INTEGER,
  start_time     TEXT,
  subject        TEXT,
  group_key      TEXT NOT NULL DEFAULT '',
  homework_text  TEXT,
  homework_state TEXT,
  item_status    TEXT NOT NULL,
  source_key     TEXT,
  PRIMARY KEY(journal_seq, item_key)
);
CREATE INDEX IF NOT EXISTS witness_items_date ON witness_items(date);
CREATE INDEX IF NOT EXISTS witness_items_key ON witness_items(source_key);

-- The import's own report. Written once, read-only afterwards: the journal row itself is never
-- updated, so the fold cache (keyed on the highest journal seq) can never go stale.
CREATE TABLE IF NOT EXISTS witness_receipts(
  witness_seq INTEGER PRIMARY KEY REFERENCES journal(seq),
  receipt     TEXT NOT NULL,
  at          INTEGER NOT NULL
);
`;

/** A unique witness per (class, source, witness id) — the natural idempotency key of an import. */
const WITNESS_UNIQUE = `
CREATE UNIQUE INDEX IF NOT EXISTS journal_witness_unique
  ON journal(class_id, json_extract(payload, '$.source'), json_extract(payload, '$.witnessId'))
  WHERE kind = 'witness'
`;

/**
 * Stage 4 — reports, roles and the moderation columns on \`ops\`.
 *
 * A hold is an op, so reach never depends on a private table and there is only one liveness rule.
 * The private material (a reporter's note, a steward's note, the report a hold came from) is kept in
 * \`report_notes\` / \`mod_notes\`, i.e. outside the log: the public read paths cannot leak what they
 * never select. A hold op stores a **digest** of the text it covers, never the text.
 *
 * Nothing is dropped or rewritten: a stage-2 file gains exactly this migration.
 */
const STAGE4 = `
CREATE TABLE IF NOT EXISTS reports(
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  class_id       TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  cell_id        TEXT NOT NULL,
  target_kind    TEXT NOT NULL,
  target_text    TEXT,
  target_seqs    TEXT,
  target_seq     INTEGER,
  target_hold_seq INTEGER,
  scope_subject  TEXT NOT NULL,
  scope_group    TEXT NOT NULL DEFAULT '',
  evidence_seq   INTEGER NOT NULL,
  reason         TEXT NOT NULL,
  at             INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS reports_cell ON reports(cell_id, id);
CREATE INDEX IF NOT EXISTS reports_class ON reports(class_id, at);
CREATE INDEX IF NOT EXISTS reports_person ON reports(participant_id, at);

-- Private text, deliberately outside the log and the public tables.
CREATE TABLE IF NOT EXISTS report_notes(report_id INTEGER PRIMARY KEY, note TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS report_event_notes(event_seq INTEGER PRIMARY KEY, note TEXT NOT NULL);

-- Which report a hold answered, and the steward's private justification. Never selected by a public
-- read path, so no redaction rule can forget it.
CREATE TABLE IF NOT EXISTS mod_notes(
  op_seq    INTEGER PRIMARY KEY,
  report_id INTEGER,
  note      TEXT
);
CREATE INDEX IF NOT EXISTS mod_notes_report ON mod_notes(report_id);

CREATE TABLE IF NOT EXISTS report_events(
  seq            INTEGER PRIMARY KEY AUTOINCREMENT,
  report_id      INTEGER NOT NULL,
  participant_id TEXT NOT NULL,
  kind           TEXT NOT NULL,
  disposition    TEXT,
  at             INTEGER NOT NULL,
  op_key         TEXT NOT NULL,
  UNIQUE(participant_id, op_key)
);
CREATE INDEX IF NOT EXISTS report_events_report ON report_events(report_id, seq);

CREATE TABLE IF NOT EXISTS role_events(
  seq            INTEGER PRIMARY KEY AUTOINCREMENT,
  class_id       TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  role           TEXT NOT NULL,
  kind           TEXT NOT NULL,
  actor          TEXT NOT NULL,
  reason         TEXT,
  at             INTEGER NOT NULL,
  op_key         TEXT NOT NULL,
  UNIQUE(actor, op_key)
);
CREATE INDEX IF NOT EXISTS role_events_person ON role_events(class_id, participant_id, role, seq);
`;


/**
 * Stage 5 (this candidate): a developer capability reads and *proposes*, never publishes.
 *
 * The only change to an existing table is six nullable columns on ops. An op written before this
 * migration, or by a human, keeps NULL in all six, so every pre-existing row, projection and fold
 * result is byte-identical.
 *
 * dev_policy      operator-owned policy: on/off, host allow-list, caps. No per-pupil authority.
 * dev_clients     applications the operator has registered (the name the human sees is pinned here,
 *                 not chosen by the requester at enrollment time).
 * dev_enrollments a pending device-flow request. It has NO class or participant: the human who
 *                 enters the code binds it to themselves at approval. It confers no authority.
 * dev_tokens      a collected capability, owned by exactly one participant, with frozen memberships
 *                 and a scopes list that is a subset of the client's registered maximum.
 * dev_proposals   the machine's write surface. A proposal is private to the subject and the track
 *                 stewards; it has no effect on the board until a human adopts it, or until a
 *                 standing rule the human created adopts it.
 * dev_rules       a bounded, expiring standing instruction from the human to auto-adopt a named
 *                 subset of one token's proposals. Default: none.
 * dev_events      append-only lifecycle ledger and idempotency record.
 * dev_audit       content-free request ledger (no body, query, text, reason, note, IP, UA).
 * dev_budget      durable fixed-window counters shared by every process.
 */
const STAGE5 = `
CREATE TABLE IF NOT EXISTS dev_policy(
  id                     INTEGER PRIMARY KEY CHECK (id = 1),
  enabled                INTEGER NOT NULL DEFAULT 1,
  host_allow             TEXT NOT NULL DEFAULT '',
  read_per_min           INTEGER NOT NULL DEFAULT 240,
  propose_per_hour       INTEGER NOT NULL DEFAULT 120,
  class_propose_per_hour INTEGER NOT NULL DEFAULT 300,
  burst_per_min          INTEGER NOT NULL DEFAULT 40,
  pending_per_token      INTEGER NOT NULL DEFAULT 20,
  pending_per_cell       INTEGER NOT NULL DEFAULT 10,
  pending_per_class      INTEGER NOT NULL DEFAULT 100,
  max_ttl_days           INTEGER NOT NULL DEFAULT 90,
  max_depth              INTEGER NOT NULL DEFAULT 4,
  updated_at             INTEGER NOT NULL,
  updated_by             TEXT NOT NULL DEFAULT 'default'
);

CREATE TABLE IF NOT EXISTS dev_clients(
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  salt          TEXT NOT NULL,
  secret_hash   TEXT NOT NULL,
  max_scopes    TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  disabled_at   INTEGER,
  disabled_by   TEXT,
  disable_reason TEXT
);

CREATE TABLE IF NOT EXISTS dev_enrollments(
  id               TEXT PRIMARY KEY,
  client_id        TEXT NOT NULL,
  scopes           TEXT NOT NULL,
  ttl_ms           INTEGER NOT NULL,
  created_at       INTEGER NOT NULL,
  expires_at       INTEGER NOT NULL,
  user_code_hash   TEXT NOT NULL UNIQUE,
  device_code_hash TEXT NOT NULL UNIQUE,
  status           TEXT NOT NULL,
  approved_at      INTEGER,
  approved_by      TEXT,
  class_id         TEXT,
  participant_id   TEXT,
  token_id         TEXT,
  denied_at        INTEGER,
  consumed_at      INTEGER,
  last_polled_at   INTEGER,
  poll_count       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS dev_enrollments_client ON dev_enrollments(client_id, status, expires_at);
CREATE INDEX IF NOT EXISTS dev_enrollments_status ON dev_enrollments(status, expires_at);

CREATE TABLE IF NOT EXISTS dev_tokens(
  id               TEXT PRIMARY KEY,
  enrollment_id    TEXT,
  parent_id        TEXT,
  root_id          TEXT NOT NULL,
  depth            INTEGER NOT NULL DEFAULT 0,
  class_id         TEXT NOT NULL,
  participant_id   TEXT NOT NULL,
  client_id        TEXT NOT NULL,
  name             TEXT NOT NULL,
  scopes           TEXT NOT NULL,
  frozen           TEXT NOT NULL,
  salt             TEXT NOT NULL,
  secret_hash      TEXT NOT NULL,
  prev_salt        TEXT,
  prev_hash        TEXT,
  prev_until       INTEGER,
  approval_kind    TEXT NOT NULL,
  approved_by      TEXT NOT NULL,
  created_at       INTEGER NOT NULL,
  expires_at       INTEGER NOT NULL,
  revoked_at       INTEGER,
  revoked_by       TEXT,
  revoke_reason    TEXT,
  suspended_at     INTEGER,
  suspended_reason TEXT,
  last_used_at     INTEGER
);
CREATE INDEX IF NOT EXISTS dev_tokens_class ON dev_tokens(class_id, created_at);
CREATE INDEX IF NOT EXISTS dev_tokens_person ON dev_tokens(participant_id, created_at);
CREATE INDEX IF NOT EXISTS dev_tokens_root ON dev_tokens(root_id);
CREATE INDEX IF NOT EXISTS dev_tokens_parent ON dev_tokens(parent_id);

CREATE TABLE IF NOT EXISTS dev_proposals(
  id             TEXT PRIMARY KEY,
  token_id       TEXT NOT NULL,
  class_id       TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  cell_id        TEXT NOT NULL,
  client_op_id   TEXT NOT NULL,
  kind           TEXT NOT NULL,
  text           TEXT,
  contradicts    TEXT,
  targets        TEXT,
  target_seq     INTEGER,
  fingerprint    TEXT NOT NULL,
  status         TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL,
  decided_at     INTEGER,
  decided_by     TEXT,
  adopted_op_seq INTEGER,
  error          TEXT,
  origin         TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS dev_proposals_op ON dev_proposals(token_id, client_op_id);
CREATE UNIQUE INDEX IF NOT EXISTS dev_proposals_fp
  ON dev_proposals(token_id, cell_id, fingerprint) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS dev_proposals_class ON dev_proposals(class_id, status, created_at);
CREATE INDEX IF NOT EXISTS dev_proposals_cell ON dev_proposals(cell_id, status, created_at);
CREATE INDEX IF NOT EXISTS dev_proposals_person ON dev_proposals(participant_id, status, created_at);

CREATE TABLE IF NOT EXISTS dev_rules(
  id             TEXT PRIMARY KEY,
  token_id       TEXT NOT NULL,
  class_id       TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  kinds          TEXT NOT NULL,
  max_per_day    INTEGER NOT NULL,
  created_at     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL,
  revoked_at     INTEGER
);
CREATE INDEX IF NOT EXISTS dev_rules_token ON dev_rules(token_id, revoked_at, expires_at);

CREATE TABLE IF NOT EXISTS dev_rule_usage(
  rule_id     TEXT NOT NULL,
  day         TEXT NOT NULL,
  proposal_id TEXT NOT NULL,
  at          INTEGER NOT NULL,
  PRIMARY KEY(rule_id, day, proposal_id)
);
CREATE INDEX IF NOT EXISTS dev_rule_usage_day ON dev_rule_usage(rule_id, day);

CREATE TABLE IF NOT EXISTS dev_events(
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  at         INTEGER NOT NULL,
  token_id   TEXT,
  enrollment_id TEXT,
  kind       TEXT NOT NULL,
  actor      TEXT NOT NULL,
  op_key     TEXT,
  detail     TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS dev_events_op ON dev_events(token_id, op_key) WHERE op_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS dev_events_token ON dev_events(token_id, seq);

CREATE TABLE IF NOT EXISTS dev_audit(
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  at          INTEGER NOT NULL,
  token_id    TEXT NOT NULL,
  class_id    TEXT NOT NULL,
  method      TEXT NOT NULL,
  route       TEXT NOT NULL,
  status      INTEGER NOT NULL,
  outcome     TEXT NOT NULL,
  target      TEXT,
  proposal_id TEXT,
  op_seq      INTEGER,
  request_id  TEXT,
  duration_ms INTEGER
);
CREATE INDEX IF NOT EXISTS dev_audit_token ON dev_audit(token_id, at);
CREATE INDEX IF NOT EXISTS dev_audit_class ON dev_audit(class_id, at);

CREATE TABLE IF NOT EXISTS dev_budget(
  bucket       TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count        INTEGER NOT NULL
);
`;

/**
 * Stage 6 (attachments): the bytes live in the same SQLite file, so an existing backup/restore
 * already contains them. Nothing is dropped or rewritten; `ops` gains one nullable column, so a row
 * written before this migration (or by an older client) still means "no files".
 *
 * attachments.upload_id is the client's idempotency key scoped to its owner; (participant_id,
 * upload_id) is unique, so a retried upload is a replay and never a second copy.
 */
const STAGE6 = `
CREATE TABLE IF NOT EXISTS attachments(
  id             TEXT PRIMARY KEY,
  class_id       TEXT NOT NULL REFERENCES classes(id),
  cell_id        TEXT NOT NULL REFERENCES cells(id),
  participant_id TEXT NOT NULL REFERENCES participants(id),
  upload_id      TEXT NOT NULL,
  name           TEXT NOT NULL,
  size           INTEGER NOT NULL,
  content_type   TEXT NOT NULL,
  safe_type      TEXT,
  sha256         TEXT NOT NULL,
  bytes          BLOB NOT NULL,
  created_at     INTEGER NOT NULL,
  UNIQUE(participant_id, upload_id)
);
CREATE INDEX IF NOT EXISTS attachments_cell ON attachments(cell_id);
CREATE INDEX IF NOT EXISTS attachments_class ON attachments(class_id, created_at);
CREATE INDEX IF NOT EXISTS attachments_person ON attachments(participant_id, created_at);
CREATE INDEX IF NOT EXISTS attachments_created ON attachments(created_at);
`;

const STAGE4_COLUMNS = [
  ["ops", "cover_key", "TEXT"],
  ["ops", "cover_author", "TEXT"],
  ["ops", "mod_reason", "TEXT"],
  ["codes", "role", "TEXT NOT NULL DEFAULT 'member'"],
];

/**
 * Idempotent column repair. The stage-1 fixture files that exist in the wild were written by slightly
 * different revisions of the stage-1 schema (one of them has no \`contradicts\`/\`targets\` on ops),
 * and \`CREATE TABLE IF NOT EXISTS\` cannot add a column to a table that already exists. Every column
 * the code reads or writes is therefore added here if it is missing, so an older stage-1 file becomes
 * usable instead of failing at the first write.
 */
const COLUMNS = [
  ["lessons", "lineage_id", "TEXT"],
  ["lessons", "origin", "TEXT"],
  ["lessons", "pattern_id", "TEXT"],
  ["lessons", "group_key", "TEXT NOT NULL DEFAULT ''"],
  ["ops", "subject_snapshot", "TEXT"],
  ["ops", "contradicts", "TEXT"],
  ["ops", "targets", "TEXT"],
  ["participants", "revoked_at", "INTEGER"],
  ["codes", "revoked", "INTEGER NOT NULL DEFAULT 0"],
];

function columnNames(db, table) {
  return new Set(db.prepare("PRAGMA table_info(" + table + ")").all().map((r) => r.name));
}

function addColumn(db, table, name, decl) {
  const have = columnNames(db, table);
  if (have.has(name)) return false;
  db.exec("ALTER TABLE " + table + " ADD COLUMN " + name + " " + decl);
  return true;
}

export const MIGRATIONS = [
  { version: 1, name: "stage1-core", sql: STAGE1 },
  {
    version: 2,
    name: "stage2-journal-witness",
    sql: STAGE2 + WITNESS_UNIQUE,
    after(db) {
      for (const [table, name, decl] of COLUMNS) addColumn(db, table, name, decl);
    },
  },
  {
    version: 3,
    name: "stage4-reports-roles-holds",
    sql: STAGE4,
    after(db) {
      for (const [table, name, decl] of STAGE4_COLUMNS) addColumn(db, table, name, decl);
    },
  },
  {
    version: 4,
    name: "developer-proposal-provenance",
    sql: STAGE5,
    after(db) {
      // Additive only: an op written before this migration keeps NULL in every provenance column,
      // so every existing row, projection and fold result is byte-identical.
      for (const [name, decl] of [
        ["origin", "TEXT"],
        ["origin_id", "TEXT"],
        ["proposal_id", "TEXT"],
        ["auto_rule_id", "TEXT"],
        ["adopted_by", "TEXT"],
        ["adopted_for", "TEXT"],
      ]) addColumn(db, "ops", name, decl);
      db.exec("CREATE INDEX IF NOT EXISTS ops_origin_id ON ops(origin_id)");
      db.exec(
        "INSERT OR IGNORE INTO dev_policy(id, enabled, host_allow, read_per_min, propose_per_hour, " +
        "class_propose_per_hour, burst_per_min, pending_per_token, pending_per_cell, pending_per_class, " +
        "max_ttl_days, max_depth, updated_at, updated_by) " +
        "VALUES(1, 1, '', 240, 120, 300, 40, 20, 10, 100, 90, 4, " + now() + ", 'migration')"
      );
    },
  },
  {
    version: 5,
    name: "private-participant-photos",
    sql: `
      CREATE TABLE IF NOT EXISTS participant_photos (
        participant_id TEXT PRIMARY KEY NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
        png BLOB NOT NULL
      ) STRICT;
    `,
  },
];

/**
 * Attachment schema repair. Additive and idempotent, like COLUMNS: a database created before this
 * feature (already at the latest recorded version) gains the table and the nullable op column on its
 * next start, and a fresh database gets them during the stage-1/2 pass. No version row is burned, so
 * the recorded migration list stays exactly the one older release notes promise.
 *
 * A pre-attachment add op keeps NULL in ops.attachments, which the code reads as "no files".
 */
function ensureAttachmentSchema(db) {
  db.exec(STAGE6);
  addColumn(db, "ops", "attachments", "TEXT");
}

export function migrate(db, { quiet = true } = {}) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)"
  );
  const done = new Set(db.prepare("SELECT version FROM schema_migrations").all().map((r) => Number(r.version)));
  const applied = [];
  for (const m of MIGRATIONS) {
    if (done.has(m.version)) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(m.sql);
      if (m.after) m.after(db);
      db.prepare("INSERT INTO schema_migrations(version, name, applied_at) VALUES(?,?,?)").run(m.version, m.name, now());
      db.exec("COMMIT");
      applied.push(m.version);
    } catch (e) {
      try { db.exec("ROLLBACK"); } catch {}
      throw e;
    }
  }
  ensureAttachmentSchema(db);
  if (!quiet && applied.length) console.log("migrations applied:", applied.join(", "));
  return applied;
}
