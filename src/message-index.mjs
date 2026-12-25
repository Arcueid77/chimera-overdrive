import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";

export class MessageIndex {
  #database;
  #trigrams = false;

  constructor(file) { this.file = file; }

  #open() {
    if (this.#database) return this.#database;
    mkdirSync(path.dirname(this.file), { recursive: true });
    const database = new DatabaseSync(this.file);
    database.exec(`
      PRAGMA busy_timeout = 3000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS indexed_sessions (session TEXT PRIMARY KEY, revision TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS indexed_messages (
        id INTEGER PRIMARY KEY, session TEXT NOT NULL, body TEXT NOT NULL, folded TEXT NOT NULL, role TEXT NOT NULL,
        recorded INTEGER NOT NULL, fingerprint TEXT NOT NULL, cursor INTEGER, position INTEGER, ordinal INTEGER
      );
      CREATE INDEX IF NOT EXISTS indexed_messages_session ON indexed_messages(session);
    `);
    try {
      database.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS message_trigrams USING fts5(folded, content='indexed_messages', content_rowid='id', tokenize='trigram');
        CREATE TRIGGER IF NOT EXISTS message_index_insert AFTER INSERT ON indexed_messages BEGIN
          INSERT INTO message_trigrams(rowid, folded) VALUES(new.id, new.folded);
        END;
        CREATE TRIGGER IF NOT EXISTS message_index_delete AFTER DELETE ON indexed_messages BEGIN
          INSERT INTO message_trigrams(message_trigrams, rowid, folded) VALUES('delete', old.id, old.folded);
        END;
      `);
      this.#trigrams = true;
    } catch { /* Exact substring search also works without SQLite's FTS5 tokenizer. */ }
    this.#database = database;
    return database;
  }

  fresh(entry) {
    const row = this.#open().prepare("SELECT revision FROM indexed_sessions WHERE session = ?").get(entry.key);
    return row?.revision === this.#revision(entry);
  }

  #revision(entry) { return JSON.stringify([entry.updated, entry.file, entry.historyDb || "", 1]); }

  replace(entry, messages) {
    const db = this.#open();
    const insert = db.prepare("INSERT INTO indexed_messages(session, body, folded, role, recorded, fingerprint, cursor, position, ordinal) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("DELETE FROM indexed_messages WHERE session = ?").run(entry.key);
      for (const { row, before, index, ordinal } of messages) {
        if (!row.text) continue;
        insert.run(entry.key, row.text, row.text.toLowerCase(), row.role, row.time || entry.updated || 0, row.fingerprint,
          before ?? null, index ?? null, ordinal ?? null);
      }
      db.prepare("INSERT OR REPLACE INTO indexed_sessions(session, revision) VALUES (?, ?)").run(entry.key, this.#revision(entry));
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  find(keys, query, from, to, limit) {
    if (!keys.length) return [];
    const db = this.#open();
    const useFts = this.#trigrams && [...query].length >= 3;
    const filters = useFts ? "AND m.id IN (SELECT rowid FROM message_trigrams WHERE message_trigrams MATCH ?)" : "";
    const args = [JSON.stringify(keys), from || 0, to || Number.MAX_SAFE_INTEGER, query];
    if (useFts) args.push('"' + query.replaceAll('"', '""') + '"');
    return db.prepare(`SELECT m.* FROM indexed_messages m JOIN json_each(?) k ON k.value = m.session
      WHERE m.recorded >= ? AND m.recorded < ? AND instr(m.folded, ?) > 0 ${filters}
      ORDER BY m.recorded DESC, m.ordinal DESC, m.cursor IS NULL DESC, m.cursor DESC, m.position DESC LIMIT ?`).all(...args, limit);
  }

  close() { this.#database?.close(); this.#database = undefined; }
}
