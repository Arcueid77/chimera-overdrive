import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { estimateTokens } from "./handoff.mjs";
import { maxPromptLength } from "./system.mjs";

// Only advance a queue on a confirmed completion in this process. A crash,
// rejection or interrupt must leave the remaining prompts for human review.
export class Dispatch {
  constructor(file, send, changed = () => {}) {
    mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.send = send;
    this.changed = changed;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS followups(id TEXT UNIQUE, owner TEXT, session TEXT, prompt TEXT, paused INTEGER);
      CREATE TABLE IF NOT EXISTS usage(id TEXT PRIMARY KEY, started INTEGER, session TEXT, cwd TEXT, agent TEXT, model TEXT, provider TEXT,
        state TEXT, input INTEGER, output INTEGER, estimated INTEGER, usd REAL, duration INTEGER);
      CREATE TABLE IF NOT EXISTS config(name TEXT PRIMARY KEY, data TEXT);
      UPDATE followups SET paused=1;
    `);
  }
  get(name, fallback = []) {
    const data = this.db.prepare("SELECT data FROM config WHERE name=?").get(name);
    return data ? JSON.parse(data.data) : fallback;
  }
  set(name, value) {
    this.db.prepare("INSERT OR REPLACE INTO config VALUES(?,?)").run(name, JSON.stringify(value));
    return value;
  }
  list() { return this.db.prepare("SELECT * FROM followups ORDER BY rowid").all(); }
  enqueue(job, prompt) {
    if (!job || !["starting","running","waiting"].includes(job.state)) throw Error("这一轮已结束，请直接发送。");
    this.validate(prompt);
    if (this.list().length >= 200) throw Error("队列已满。");
    this.db.prepare("INSERT INTO followups VALUES(?,?,?,?,0)").run(randomUUID(), job.id, job.key, prompt);
    this.changed();
  }
  validate(prompt) {
    if (typeof prompt !== "string" || !prompt.trim() || prompt.length > maxPromptLength) throw Error("请输入有效的后续消息。");
  }
  edit(id, prompt) {
    if (prompt != null) this.validate(prompt);
    const result = prompt == null ? this.db.prepare("DELETE FROM followups WHERE id=?").run(id)
      : this.db.prepare("UPDATE followups SET prompt=? WHERE id=?").run(prompt,id);
    if (!result.changes) throw Error("该消息已离开队列。");
    this.changed();
  }
  bind(owner, key) { this.db.prepare("UPDATE followups SET session=? WHERE owner=?").run(key,owner); }
  resume(id) {
    const row = this.db.prepare("SELECT * FROM followups WHERE id=? AND paused=1").get(id);
    if (!row?.session) throw Error("请复制消息到已连接的会话。");
    this.next(row.owner, row.session);
  }
  next(owner, key) {
    const first = this.db.prepare("SELECT * FROM followups WHERE owner=? ORDER BY rowid LIMIT 1").get(owner);
    if (!first) return;
    this.db.prepare("UPDATE followups SET paused=1 WHERE owner=?").run(owner);
    try {
      if (!key) throw Error("没有可续接的会话。");
      const job = this.send({ key, prompt: first.prompt, request: first.id });
      this.db.prepare("DELETE FROM followups WHERE id=?").run(first.id);
      this.db.prepare("UPDATE followups SET owner=?,paused=0 WHERE owner=?").run(job.id,owner);
    } finally { this.changed(); }
  }
  finish(job) {
    if (!this.db.isOpen) return;
    const exact = job.usage?.input != null && job.usage?.output != null;
    this.db.prepare("INSERT OR REPLACE INTO usage VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run(job.id,job.started,job.key,
      job.cwd,job.agent,job.modelInfo?.model || job.modelSelection?.model || "", job.providerName || job.connection || "",
      job.state, job.usage?.input ?? estimateTokens(job.prompt), job.usage?.output ?? estimateTokens(job.text),
      exact ? 0 : 1, job.usage?.usd ?? null, Date.now()-job.started);
    this.bind(job.id, job.key);
    if (job.state === "completed") this.next(job.id,job.key);
    else this.db.prepare("UPDATE followups SET paused=1 WHERE owner=?").run(job.id);
    this.changed();
  }
  stats(cwd, since = 0) {
    return this.db.prepare(`SELECT agent, model, provider, count(*) turns, sum(input) as input, sum(output) as output,
      sum(estimated) estimated,sum(usd) usd,count(usd) priced, sum(duration) duration, sum(state='failed') failures
      FROM usage WHERE (?='' OR cwd=?) AND started>=? GROUP BY agent,model,provider ORDER BY turns DESC`).all(cwd,cwd,since);
  }
  close() { this.db.close(); }
}
