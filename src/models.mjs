// src/models.mjs —— CodeArts 模型表（静态目录 + 上下文窗口 + 免费额度标记）
import { MULTIMODAL_MODEL_IDS, upstreamModelId } from "./internal.mjs"

export const CATALOG = [
  { id: "GLM-5.2", name: "GLM-5.2", context: 202_752, output: 65_536 },
  { id: "GLM-5.1", name: "GLM-5.1", context: 202_752, output: 65_536 },
  { id: "glm-5.3-flash", name: "GLM-5.3 Flash", context: 1_048_576, output: 65_536, free: true },
  { id: "openpangu-2.0-flash", name: "openPangu 2.0 Flash", context: 131_072, output: 65_536 },
  { id: "openpangu-2.0-pro", name: "openPangu 2.0 Pro", context: 131_072, output: 65_536 },
  { id: "deepseek-v4-flash-0731", name: "DeepSeek V4 Flash", context: 1_048_576, output: 65_536, free: true },
  { id: "deepseek-v4-pro-0813", name: "DeepSeek V4 Pro", context: 1_048_576, output: 65_536, free: true },
  { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", context: 1_048_576, output: 65_536, free: true },
  // 带日期的 id 是另一个模型（错峰倍率不同），且属官方内核声明的多模态内部通道。
  { id: "deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash 1017", context: 1_048_576, output: 65_536, free: true },
  { id: "kimi-k3", name: "Kimi K3", context: 1_000_000, output: 128_000 },
  { id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro", context: 1_000_000, output: 128_000 },
]

export const FREE_MODELS = new Set(CATALOG.filter((m) => m.free).map((m) => m.id))

/**
 * magpie 模型条目（cost 全 0：CodeArts 按积分包计量，模型单价由「消耗系数」决定）。
 *
 * 注意三处契约拼写（写错位置 = 静默为假，不报错）：
 * - `tool_call`：config() 静态目录（下划线）
 * - `toolcall`：provider.models() 动态目录（无下划线）
 *   本函数两者都写，因为它同时服务于静态与动态两处。
 * - `free`：是否消耗订阅/积分额度（不是 `rate===0`），漏写会让免费模型按付费计权。
 */
export function toModelEntry(m, { multimodal } = {}) {
  const upstream = upstreamModelId(m.id)
  const isImage = multimodal ?? MULTIMODAL_MODEL_IDS.has(upstream)
  return {
    id: m.id,
    name: m.name,
    api: { id: m.id, url: "", npm: "@ai-sdk/openai-compatible" },
    status: "active",
    limit: { context: m.context ?? 0, output: m.output ?? 0 },
    free: m.free === true,
    tool_call: true,
    toolcall: true,
    reasoning: true,
    attachment: false,
    modalities: { input: isImage ? ["text", "image"] : ["text"], output: ["text"] },
    capabilities: {
      temperature: true,
      reasoning: true,
      toolcall: true,
      attachment: false,
      input: { text: true, image: isImage, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
  }
}

export function staticModels() {
  return Object.fromEntries(CATALOG.map((m) => [m.id, toModelEntry(m)]))
}

/**
 * 模型表装饰：积分倍率写进显示名（选号时直接看出贵不贵）+ 白名单 + 服务端思考档位。
 * 只动 name 与附加字段，绝不动 id / api.id / capabilities。
 */
export function decorateModels(models, { showRatios = true, whitelist = "", variants = null } = {}) {
  const allow = String(whitelist ?? "")
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  const out = {}
  for (const [id, entry] of Object.entries(models ?? {})) {
    if (allow.length) {
      const bare = id.replace(/^officeace-/, "")
      if (!allow.includes(id) && !allow.includes(bare) && !allow.includes(upstreamModelId(id))) continue
    }
    const e = { ...entry }
    if (showRatios) {
      const ratio = e.ratio || e.rate || ""
      const off = e.offPeakRatio && e.offPeakRatio !== ratio ? `（闲时 ${e.offPeakRatio}）` : ""
      if (ratio && !String(e.name ?? "").includes(String(ratio))) {
        e.name = `${e.name ?? id} · ${ratio}${off}`
      }
    }
    if (variants && typeof variants === "object") {
      const v = variants[upstreamModelId(id)] ?? variants[id.replace(/^officeace-/, "")] ?? variants[id]
      if (Array.isArray(v) && v.length) e.reasoningVariants = v
    }
    out[id] = e
  }
  return out
}

/** 从合并模型表里挑出 OfficeAce 独立 provider 用的无前缀条目。 */
export function officeaceOnlyModels(models) {
  const out = {}
  for (const [id, entry] of Object.entries(models ?? {})) {
    if (!id.startsWith("officeace-")) continue
    out[id.slice("officeace-".length)] = { ...entry, id: id.slice("officeace-".length), api: { ...entry.api, id: id.slice("officeace-".length) } }
  }
  return out
}
