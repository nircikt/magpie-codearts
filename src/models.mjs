// src/models.mjs —— CodeArts 模型表（静态目录 + 上下文窗口 + 免费额度标记）
export const CATALOG = [
  { id: "GLM-5.2", name: "GLM-5.2", context: 202_752, output: 65_536 },
  { id: "GLM-5.1", name: "GLM-5.1", context: 202_752, output: 65_536 },
  { id: "glm-5.3-flash", name: "GLM-5.3 Flash", context: 1_048_576, output: 65_536, free: true },
  { id: "openpangu-2.0-flash", name: "openPangu 2.0 Flash", context: 131_072, output: 65_536 },
  { id: "openpangu-2.0-pro", name: "openPangu 2.0 Pro", context: 131_072, output: 65_536 },
  { id: "deepseek-v4-flash-0731", name: "DeepSeek V4 Flash", context: 1_048_576, output: 65_536, free: true },
  { id: "deepseek-v4-pro-0813", name: "DeepSeek V4 Pro", context: 1_048_576, output: 65_536, free: true },
  { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", context: 1_048_576, output: 65_536, free: true },
]

export const FREE_MODELS = new Set(CATALOG.filter((m) => m.free).map((m) => m.id))

/** magpie 模型条目（cost 全 0：CodeArts 按积分包计量，模型单价由「消耗系数」决定）。 */
export function toModelEntry(m) {
  return {
    id: m.id,
    name: m.name,
    api: { id: m.id, url: "", npm: "@ai-sdk/openai-compatible" },
    status: "active",
    limit: { context: m.context ?? 0, output: m.output ?? 0 },
    tool_call: true,
    reasoning: true,
    attachment: false,
    modalities: { input: ["text"], output: ["text"] },
    capabilities: {
      temperature: true,
      reasoning: true,
      toolcall: true,
      attachment: false,
      input: { text: true, image: false, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
  }
}

export function staticModels() {
  return Object.fromEntries(CATALOG.map((m) => [m.id, toModelEntry(m)]))
}
