import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "toml";
import { connectCodex } from "./adapters/codex.mjs";
import { contextLimits, tokenLimit } from "./model-options.mjs";
import { executable, home, runCli } from "./system.mjs";

async function configFile(file, parseFile = JSON.parse) {
  try { return parseFile((await readFile(file, "utf8")).replace(/^\uFEFF/, "")); }
  catch { return {}; }
}

async function codexContext({ cwd, model, runtime, signal, scope }) {
  const cli = executable("codex");
  if (!cli) return { model };
  const readConfig = async () => {
    const rpc = await connectCodex({ cwd, runtime, scope, cli, timeout: 5000, signal });
    try { return (await rpc.call("config/read", { cwd, includeLayers: false }, 4500))?.config || {}; }
    finally { await rpc.shutdown(); }
  };
  const config = await readConfig().catch(() => null);
  signal?.throwIfAborted();
  if (!config) return { model };
  const selected = model || config.model;
  const configured = contextLimits(config);
  if (configured.window) return { model: selected, ...configured, source: "Codex 生效配置" };
  if (!selected) return { model };
  let data;
  if (typeof config.model_catalog_json === "string" && config.model_catalog_json) {
    data = await configFile(path.resolve(cwd, config.model_catalog_json));
  } else if ((!config.model_provider || config.model_provider === "openai") && !runtime.modelProvider && !config.openai_base_url) {
    const result = await runCli(cli, ["debug", "models", "--bundled"], {
      cwd, env: scope ? { CODEX_HOME: scope } : {}, signal, timeout: 5000,
    });
    data = JSON.parse(result.stdout);
  }
  const row = data?.models?.find((item) => item.slug === selected);
  const window = tokenLimit(row?.context_window);
  if (!window) return { model: selected };
  const fraction = Number(row.effective_context_window_percent);
  const maxInput = Number.isFinite(fraction) && fraction > 0 && fraction <= 100 ? Math.floor(window * fraction / 100) : undefined;
  return { model: selected, window, maxInput, source: "Codex 本机模型表" };
}

async function kimiContext({ model, root }) {
  const config = await configFile(path.join(process.env.KIMI_CODE_HOME || path.join(root, ".kimi-code"), "config.toml"), parse);
  const selected = model || config.default_model;
  const row = config.models?.[selected] || Object.values(config.models || {}).find((item) => item.model === selected);
  const window = tokenLimit(row?.max_context_size);
  return { model: selected, ...(window ? { window, source: "Kimi Code 本机配置" } : {}) };
}

async function miniMaxContext({ cwd, model, signal }) {
  const cli = executable("minimax");
  if (!cli) return { model };
  const output = await runCli(cli, ["provider", "list", "--json"], { cwd, signal, timeout: 4500 });
  const data = JSON.parse(output.stdout);
  const providers = Array.isArray(data.providers) ? data.providers : [];
  const models = providers.flatMap((provider) => (Array.isArray(provider.models) ? provider.models : []).filter(Boolean)
    .map((row) => ({ ...row, id: row.id || row.model || row.modelId, provider: provider.providerId, activeProvider: provider.active })));
  const selected = model || data.activeModel || data.defaultModel;
  const possible = selected ? models.filter((row) => row.id === selected || row.provider + "/" + row.id === selected)
    : models.filter((row) => row.active || row.isDefault || row.activeProvider);
  if (possible.length !== 1) return { model: selected };
  const row = possible[0];
  const limits = contextLimits(row);
  return { model: selected || row.id, ...limits, ...(limits.window ? { source: "MiniMax Code 供应商模型表" } : {}) };
}

async function openCodeContext({ cwd, model, root }) {
  const paths = [path.join(process.env.XDG_CONFIG_HOME || path.join(root, ".config"), "opencode", "opencode.json"),
    process.env.OPENCODE_CONFIG, path.join(cwd, "opencode.json")].filter(Boolean);
  const configs = await Promise.all(paths.map((file) => configFile(file)));
  const selected = model || configs.findLast((config) => config.model)?.model;
  if (typeof selected !== "string" || !selected.includes("/")) return { model: selected };
  const [provider, ...id] = selected.split("/");
  const row = configs.map((config) => (config.provider || config.providers)?.[provider]?.models?.[id.join("/")]).findLast(Boolean);
  const limits = contextLimits(row);
  return { model: selected, ...limits, ...(limits.window ? { source: "OpenCode 本机模型配置" } : {}) };
}

const probes = { codex: codexContext, kimi: kimiContext, minimax: miniMaxContext, opencode: openCodeContext };

export async function targetContext({ agent, cwd, model, runtime, observed, window, signal, scope, root = home }) {
  if (window) return { model, window, source: "手动填写" };
  const input = { cwd, model: model || runtime.model || "", runtime, root, signal, scope };
  const probed = await probes[agent]?.(input).catch(() => undefined);
  signal?.throwIfAborted();
  if (probed?.window) return probed;
  const selected = probed?.model || input.model || observed?.model || "";
  if (observed?.window && observed.model === selected) return { ...contextLimits(observed), model: selected, source: "目标 CLI 最近报告" };
  return { model: selected, source: "目标 CLI 未报告" };
}
