// src/internal.mjs —— 从官网客户端逆向得到的内部通道/风控闸门（纯函数，可单测）
//
// 来源：CodeArts Agent 内核与社区包 README 的实测协议（snap-access / opengw / IAM /
// OfficeAce MaaS / STS / IDE / Desktop）。这里只放**判定与构造**，不发网络请求。

/** 国内站 API 主机（凭据只签这些主机；请求发往其他地址在签名发出前就拒绝）。 */
export const SNAP_HOST_CN = "https://snap-access.cn-north-4.myhuaweicloud.com"
export const OPENGW_HOST_CN = "https://opengw.developer.huaweicloud.com"
export const SNAP_HOST_INTL = "https://snap-access.ap-southeast-1.myhuaweicloud.com"

/** 允许签名/直连的主机集合（按站分；IAM 不属于这个集合：IAM 只由插件自己签名读一次手机号）。 */
export function signedHostsOf(station) {
  const cn = [SNAP_HOST_CN, OPENGW_HOST_CN]
  const intl = [SNAP_HOST_INTL]
  return station === "international" ? intl.map((u) => new URL(u).host) : cn.map((u) => new URL(u).host)
}

export function isSignedHost(url, station) {
  const host = hostOf(url)
  return host !== "" && signedHostsOf(station).includes(host)
}

export function hostOf(url) {
  try {
    return new URL(String(url ?? "")).host
  } catch {
    return ""
  }
}

/** 拒绝非允许主机上的签名请求：凭据不发出，也不跟随重定向。 */
export function hostGuardError(url, station) {
  if (isSignedHost(url, station)) return null
  return Object.assign(
    new Error(`拒绝对 ${hostOf(url) || "未知主机"} 签名/发送：凭据只发往本站允许的主机（${signedHostsOf(station).join(", ")}）`),
    { status: 403, signIn: "kept", diag: { kind: "host_not_allowed" } },
  )
}

// ═══ 内部模型通道 ══════════════════════════════════════════════

/**
 * CodeArts agent kernel 在 `multimodalModels` 里声明的 5 个内部多模态模型
 * （2026-11-23 实测，0.2.9）。图片以 data URL 走同一个 `/api/v2/chat/completions`；
 * 其余模型对图片回 `InferHub.001001020.406`。
 */
export const MULTIMODAL_MODEL_IDS = new Set([
  "deepseek-v4.1-flash-1017",
  "glm-5.3-flash",
  "deepseek-v4.1-flash",
  "kimi-k3.1-pro",
  "kimi-k3",
])

export function isMultimodalModel(model) {
  return MULTIMODAL_MODEL_IDS.has(upstreamModelId(model))
}

/** 上游模型 id：剥掉 `codearts/` / `officeace/` 前缀。 */
export function upstreamModelId(model) {
  const s = String(model ?? "").trim()
  if (s.startsWith("codearts/")) return s.slice("codearts/".length)
  if (s.startsWith("officeace/")) return s.slice("officeace/".length)
  return s
}

/** 带日期的模型 id 是另一个模型（错峰倍率不同），不能折叠进同名无日期模型。 */
export function isDatedModel(model) {
  return /-\d{4}$/.test(String(model ?? "").trim())
}

// ═══ 并发 / 风控闸门 ════════════════════════════════════════════

/** 会话占满：厂商限 3 个并发会话（x-ot-session-id 区分），第 4 个回这个码。 */
export const SESSION_LIMIT_CODE = "TM.00001041"
export const SESSION_LIMIT_RE = /TM\.00001041|并发会话数已达上限/

/** 网关 WAF 对非官方 UA（magpie/…、opencode/…）的拒绝：拒绝的是请求，不是登录。 */
export const GATEWAY_REFUSED_CODE = "TM.00000001"
export const GATEWAY_REFUSED_RE = /TM\.00000001|网络繁忙，请稍后重试/

/** 网关排队：429 + `queue-status: queued` + trace-id + retry-after。 */
export function queueInfoOf(headers) {
  if (String(headers?.get?.("queue-status") ?? "").toLowerCase() !== "queued") return undefined
  const traceId = headers?.get?.("trace-id")
  if (!traceId) return undefined
  const after = Number(headers?.get?.("retry-after") ?? 5)
  return { traceId, retryAfter: Number.isFinite(after) && after >= 0 ? after : 5 }
}

/** 队列的查询/退出端点（社区包实测：GET 看状态，DELETE 退出队列）。 */
export const TRACE_QUEUE_URL = (traceId) =>
  `${SNAP_HOST_CN}/v1/trace/queue/${encodeURIComponent(traceId)}`

/**
 * 宿主是否还有别的候选（`x-magpie-fallback: 1`）：有则排队请求应立即退出队列并回 503 + Retry-After，
 * 让宿主改问下一个账号/成员；没有则像官方客户端一样在队列里等到被 promoted。
 */
export function fallbackRequested(headers) {
  return String(headers?.get?.("x-magpie-fallback") ?? "").trim() === "1"
}

/** 会话忙退避：指数 + ±20% 抖动，避免并发调用者同拍。 */
export function sessionRetryDelayMs(attempt, delays = [2_000, 4_000, 6_000, 8_000, 10_000]) {
  const base = delays[Math.min(attempt, delays.length - 1)] ?? 0
  return Math.round(base * (0.8 + Math.random() * 0.4))
}

// ═══ OfficeAce 内部计费目录 / 必定 404 模型 ═════════════════════

export const OA_TOKEN_RATES_PATH = "/v1/model-token-rates"
/** 目录里有但实测对话必 404 的 id（永不列出）。 */
export const OA_NEVER_MODEL_IDS = new Set([
  "deepseek-v4.1-flash-1017",
  "deepseek-v4.1-flash-bnt",
  "deepseek-v4-pro",
])

export function isOaNeverModel(model) {
  return OA_NEVER_MODEL_IDS.has(upstreamModelId(model))
}

// ═══ IAM 手机号（内部标识，不入 SIGNED_HOSTS）═══════════════════

export const IAM_HOST = "https://iam.cn-north-4.myhuaweicloud.com"
export const IAM_USER_URL = (userId) => `${IAM_HOST}/v3.0/OS-USER/users/${encodeURIComponent(userId)}`

// ═══ 官方客户端标识（UA 与登录插件指纹）═════════════════════════

/** 华为 WAF 对 `magpie/…`/`opencode/…` 回 403 TM.00000001；用官方 Agent 内核的 UA。 */
export const CHAT_USER_AGENT = "ai-sdk/provider-utils/4.0.21 runtime/bun/1.4.4"
export const LOGIN_PLUGIN_NAME = "snap_AIIDE"
export const LOGIN_PLUGIN_VERSION = "5.2.0"
export const CLIENT_ID = "codearts-agent"
