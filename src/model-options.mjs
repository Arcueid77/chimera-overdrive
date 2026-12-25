function value(input, limit) { return typeof input === "string" ? input.trim().slice(0, limit) : ""; }

export function tokenLimit(input) {
  if (typeof input === "string" && /^\d+$/.test(input)) input = Number(input);
  return Number.isSafeInteger(input) && input > 0 ? input : undefined;
}

export function contextLimits(input) {
  const window = tokenLimit(input?.window ?? input?.contextWindow ?? input?.context_window ?? input?.maxContextTokens
    ?? input?.modelContextWindow ?? input?.model_context_window ?? input?.contextLimit ?? input?.context_limit ?? input?.limit?.context);
  if (!window) return {};
  const maxInput = tokenLimit(input?.maxInput ?? input?.maxInputTokens ?? input?.input_limit ?? input?.limit?.input);
  const maxOutput = tokenLimit(input?.maxOutput ?? input?.maxOutputTokens ?? input?.output_limit ?? input?.limit?.output);
  return { window, ...(maxInput ? { maxInput } : {}), ...(maxOutput ? { maxOutput } : {}) };
}

export function modelSelection(input) {
  return { model: value(input?.model, 240), effort: value(input?.effort, 80) };
}

function choices(items) {
  if (!Array.isArray(items)) return [];
  return items.flatMap((item) => Array.isArray(item?.options) ? item.options : [item])
    .map((item) => ({ value: value(item?.value ?? item?.modelId, 240), label: value(item?.label ?? item?.name, 120),
      ...contextLimits({ ...item?._meta, ...item }) }))
    .filter((item) => item.value).slice(0, 150);
}

export function modelReport(input) {
  const selected = modelSelection(input);
  return { ...selected, ...contextLimits(input), models: choices(input?.models), efforts: choices(input?.efforts) };
}

export function acpModelControls(state) {
  const options = Array.isArray(state?.configOptions) ? state.configOptions.filter((item) => item?.type === "select") : [];
  const model = options.find((item) => item.category === "model" || item.id === "model");
  const effort = options.find((item) => item.category === "thought_level" ||
    /^(?:effort|thinking|thought[ _-]?level|reasoning(?:[ _-]?effort)?)$/i.test(item.id));
  return { model, effort };
}

export function acpModelReport(state) {
  const { model, effort } = acpModelControls(state);
  const selected = model?.currentValue ?? state?.models?.currentModelId;
  const models = model?.options ?? state?.models?.availableModels;
  const current = choices(models).find((item) => item.value === selected);
  return modelReport({ model: selected, effort: effort?.currentValue, models, efforts: effort?.options,
    ...contextLimits(current), ...contextLimits({ ...state?._meta, ...state, window: state?.usage?.size }) });
}

export const claudeEfforts = ["low", "medium", "high", "xhigh", "max"].map((value) => ({ value, label: value }));
export const codexEfforts = ["none", "minimal", "low", "medium", "high", "xhigh"].map((value) => ({ value, label: value }));
