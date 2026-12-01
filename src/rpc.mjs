import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { safeError } from "./system.mjs";

export class RpcError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "RpcError";
    this.code = code;
  }
}

export class RpcProcess {
  #child;
  #lines;
  #pending = new Map();
  #id = 0;
  #closed = false;
  #stderr = "";
  #resolveExit;
  #childClosed;

  constructor(spec, args, { cwd, env = {}, remove = [], jsonrpc = true, secrets = [], notification, request } = {}) {
    this.notification = notification;
    this.onRequest = request;
    this.jsonrpc = jsonrpc;
    this.secrets = secrets;
    this.exited = new Promise((resolve) => { this.#resolveExit = resolve; });
    const childEnv = { ...process.env, ...env };
    for (const key of remove) delete childEnv[key];
    // Electron passes this flag when a packaged CLI entry point needs Node.
    delete childEnv.ELECTRON_RUN_AS_NODE;
    this.#child = spawn(spec.command, [...spec.args, ...args], {
      cwd, env: childEnv, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false,
    });
    this.#childClosed = new Promise((resolve) => this.#child.once("close", resolve));
    this.#lines = createInterface({ input: this.#child.stdout, crlfDelay: Infinity });
    this.#lines.on("line", (line) => this.#receive(line));
    this.#child.stderr.on("data", (chunk) => {
      this.#stderr = (this.#stderr + chunk.toString("utf8")).slice(-2200);
    });
    this.#child.stdin.on("error", (error) => this.#fail(error));
    this.#child.on("error", (error) => this.#fail(error));
    this.#child.on("close", (code, signal) => {
      const lastLine = this.#stderr.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-2).join(" ");
      this.#fail(new RpcError(
        lastLine || "Agent 进程已退出" + (signal ? " (" + signal + ")" : code == null ? "" : " (" + code + ")"), code,
      ));
    });
  }

  #write(frame) {
    if (this.#closed || !this.#child.stdin.writable) throw new RpcError("Agent 连接已关闭。");
    const envelope = this.jsonrpc ? { jsonrpc: "2.0", ...frame } : frame;
    this.#child.stdin.write(JSON.stringify(envelope) + "\n");
  }

  #receive(line) {
    let frame;
    try { frame = JSON.parse(line); } catch { return; }
    if (!frame || typeof frame !== "object") return;
    if (typeof frame.method === "string") {
      if (frame.id != null) {
        Promise.resolve().then(async () => {
          if (!this.onRequest) throw new RpcError("该操作尚不可用。", -32601);
          const result = await this.onRequest(frame.method, frame.params || {});
          this.#write({ id: frame.id, result: result ?? null });
        }).catch((error) => {
          try { this.#write({ id: frame.id, error: { code: error.code || -32603, message: safeError(error, this.secrets) } }); }
          catch { /* The client was closed while the request was pending. */ }
        });
      } else {
        try { this.notification?.(frame.method, frame.params || {}); }
        catch { /* A malformed notification must not interrupt later turns. */ }
      }
      return;
    }
    const pending = this.#pending.get(frame.id);
    if (!pending) return;
    this.#pending.delete(frame.id);
    clearTimeout(pending.timer);
    if (frame.error) pending.reject(new RpcError(safeError(frame.error, this.secrets), frame.error.code));
    else pending.resolve(frame.result);
  }

  #fail(error) {
    if (this.#closed) return;
    this.#closed = true;
    const clean = new RpcError(safeError(error, this.secrets), error.code);
    this.#resolveExit(clean);
    for (const { timer, reject } of this.#pending.values()) {
      clearTimeout(timer);
      reject(clean);
    }
    this.#pending.clear();
    this.#lines.close();
  }

  get closed() { return this.#closed; }

  call(method, params, timeout = 30000) {
    return new Promise((resolve, reject) => {
      const id = ++this.#id;
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new RpcError("Agent 未按时回应 " + method + "。", "TIMEOUT"));
      }, timeout);
      this.#pending.set(id, { resolve, reject, timer });
      try { this.#write({ method, id, ...(params === undefined ? {} : { params }) }); }
      catch (error) {
        this.#pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  notify(method, params) {
    this.#write({ method, ...(params === undefined ? {} : { params }) });
  }

  dispose() {
    if (!this.#closed) this.#fail(new RpcError("Agent 连接已关闭。"));
    if (this.#child.exitCode != null || this.#child.signalCode != null) return;
    this.#child.stdin.end();
    const timer = setTimeout(() => {
      if (this.#child.exitCode == null && this.#child.signalCode == null) this.#child.kill();
    }, 1800);
    timer.unref?.();
  }

  async shutdown() {
    this.dispose();
    let timeout;
    try {
      await Promise.race([
        this.#childClosed,
        new Promise((resolve) => { timeout = setTimeout(resolve, 2500); }),
      ]);
    } finally { clearTimeout(timeout); }
  }
}
