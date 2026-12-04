function value(input, limit) { return typeof input === "string" ? input.trim().slice(0, limit) : ""; }

export function modelSelection(input) {
  return { model: value(input?.model, 240), effort: value(input?.effort, 80) };
}

function choices(items) {
  if (!Array.isArray(items)) return [];
  return items.flatMap((item) => Array.isArray(item?.options) ? item.options : [item])
    .map((item) => ({ value: value(item?.value ?? item?.modelId, 240), label: value(item?.label ?? item?.name, 120) }))
    .filter((item) => item.value).slice(0, 150);
}

export function modelReport(input) {
  const selected = modelSelection(input);
  return { ...selected, models: choices(input?.models), efforts: choices(input?.efforts) };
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
  return modelReport({ model: model?.currentValue ?? state?.models?.currentModelId, effort: effort?.currentValue,
    models: model?.options ?? state?.models?.availableModels, efforts: effort?.options });
}

export const claudeEfforts = ["low", "medium", "high", "xhigh", "max"].map((value) => ({ value, label: value }));
export const codexEfforts = ["none", "minimal", "low", "medium", "high", "xhigh"].map((value) => ({ value, label: value }));
