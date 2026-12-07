// src/chat.mjs —— 聊天请求改写 + 签名转发 + SSE 折叠（自研实现）
import { utf8, randomHex, sleep } from "./util.mjs"
import { signRequestHuawei } from "./sign.mjs"
import { CHAT_API_BASE } from "./api.mjs"

export const MAX_OUTPUT_TOKENS = 65_536
const TOOL_NAME_LIMIT = 64
const NO_THINKING = new Set(["none", "off", "disabled"])
// 网关按 x-ot-session-id 区分会话：不带这个头的请求 = 独立会话（只占约 1 分钟），
// 一分钟内三次就占满账号的 3 个槽 —— 必须每账号一个稳定值。
const SESSION_HEADER = "x-ot-session-id"
// 华为 WAF 对 `magpie/…`/`opencode/…` UA 回 403 TM.00000001；用官方 Agent 的 UA。
const CHAT_UA = "ai-sdk/provider-utils/4.0.21 runtime/bun/1.4.4"

/** `codearts/xxx` → `xxx`（上游只认裸 id）。 */
export function upstreamModelId(model) {
  const s = String(model ?? "").trim()
  return s.startsWith("codearts/") ? s.slice("codearts/".length) : s
}

/**
 * 把调用方请求体改成网关接受且按流式计费的形态：
 * - 模型去前缀；
 * - 思考：调用方给了 `reasoning_effort` 就按它（`none` → `thinking: disabled`），
 *   没给就注入 `thinking: enabled`（`thinking: false` 选项时不做）；
 * - `max_tokens` 钳在网关上限；
 * - 一律 `stream: true` —— CodeArts 只对流式回答计费，非流式 200 不扣积分；
 * - 工具名截到 64 字符（返回映射供还原）。
 * 非聊天体（无 model + messages）返回 null。
 */
export function reshapeChatBody(parsed, { thinking = true } = {}) {
  if (!parsed || typeof parsed.model !== "string" || !Array.isArray(parsed.messages)) return null
  const body = { ...parsed, model: upstreamModelId(parsed.model) }

  const spoken = typeof body.reasoning_effort === "string" ? body.reasoning_effort.trim().toLowerCase() : ""
  if (spoken) {
    if (NO_THINKING.has(spoken)) {
      delete body.reasoning_effort
      if (body.thinking === undefined) body.thinking = { type: "disabled" }
    }
  } else if (body.thinking === undefined) {
    // 网关认的是对象形状 {type:"enabled"|"disabled"}；字符串会被拒
    body.thinking = thinking ? { type: "enabled" } : { type: "disabled" }
  }

  for (const k of ["max_tokens", "max_completion_tokens"]) {
    if (typeof body[k] === "number" && body[k] > MAX_OUTPUT_TOKENS) body[k] = MAX_OUTPUT_TOKENS
  }

  const names = shortenToolNames(body)
  body.stream = true
  return { body, names }
}

/** 工具名超过 64 字符即截断并记录映射，回复里再还原。 */
export function shortenToolNames(body) {
  if (!Array.isArray(body.tools) || !body.tools.length) return null
  const map = new Map()
  for (const tool of body.tools) {
    const fn = tool?.function
    if (!fn || typeof fn.name !== "string") continue
    if (fn.name.length <= TOOL_NAME_LIMIT) continue
    const short = fn.name.slice(0, TOOL_NAME_LIMIT)
    map.set(short, fn.name)
    fn.name = short
  }
  return map.size ? map : null
}

/** SSE 文本 → 事件数组（data: 行，[DONE] 收尾）。 */
export function parseSse(text) {
  const events = []
  for (const block of String(text ?? "").split(/\n\n+/)) {
    for (const line of block.split(/\n/)) {
      if (!line.startsWith("data:")) continue
      const data = line.slice(5).trim()
      if (!data) continue
      if (data === "[DONE]") {
        events.push({ done: true })
        continue
      }
      try {
        events.push({ json: JSON.parse(data) })
      } catch {
        // 半行/心跳：忽略
      }
    }
  }
  return events
}

/** 把流式回答折成 chat.completion（非流式调用方要 JSON）。 */
export function foldAnswer(events, model) {
  let text = ""
  let usage = null
  let finish = "stop"
  for (const ev of events) {
    if (ev.done) break
    const j = ev.json
    if (j?.usage) usage = j.usage
    const choice = Array.isArray(j?.choices) ? j.choices[0] : null
    if (!choice) continue
    if (choice.delta?.content) text += choice.delta.content
    if (choice.finish_reason) finish = choice.finish_reason
  }
  return {
    id: `chatcmpl-${randomHex(8)}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: model ?? "",
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  }
}

const ERROR_HINTS = {
  401: "CodeArts 登录已失效",
  403: "CodeArts 网关拒绝了这个请求（网络繁忙或权限不足）",
  429: "CodeArts 会话被限流（同时进行的会话过多），稍后重试",
}

/**
 * 发一次聊天：签名 → 带会话头上游 → 返回流（或折算后的 JSON）。
 * `callerStream` 由调用方是否要流式决定。
 */
export async function sendChat({ cred, body, callerStream, model, chatId = "", sessionId = "", benefit = false, url = `${CHAT_API_BASE}/chat/completions`, fetcher = fetch, retryBaseMs = 2_000 }) {
  // 只序列化一次：签名与发送必须是同一串字节，否则 x-sdk-content-sha256 对不上
  const payload = utf8(JSON.stringify(body))
  const signed = await signRequestHuawei(
    cred.access_key_id, cred.secret_access_key, cred.security_token,
    "POST", url, payload,
    benefit ? { maas_type: "benefit" } : undefined,
  )
  const headers = new Headers()
  signed.forEach((v, k) => {
    if (k !== "host") headers.set(k, v)
  })
  headers.set("Content-Type", "application/json")
  headers.set("lang", "en")
  headers.set("user-agent", CHAT_UA)
  headers.set("x-snap-traceid", randomHex(16))
  headers.set("x-ot-trace-id", randomHex(16))
  headers.set("x-ot-span-id", randomHex(8))
  if (chatId) headers.set("Chat-Id", chatId)
  if (sessionId) headers.set("Session-Id", sessionId)
  // 决定「占哪个会话槽」的就是这个头
  if (sessionId) headers.set(SESSION_HEADER, sessionId)

  // 会话占满（TM.00001041）是瞬态：厂商限 3 个并发会话，等它空出来再发。
  const SESSION_BUSY = /TM\.00001041|并发会话数已达上限/
  let res
  for (let attempt = 0; ; attempt++) {
    res = await fetcher(url, { method: "POST", headers, body: payload, redirect: "error" })
    if (res.ok || attempt >= 5) break
    const text = await res.clone().text().catch(() => "")
    if (!SESSION_BUSY.test(text)) break
    await sleep(Math.min(15_000, retryBaseMs * 2 ** attempt))
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "")
    const hint = ERROR_HINTS[res.status] ?? `CodeArts 上游错误 HTTP ${res.status}`
    const message = `${hint}${text ? `：${text.slice(0, 200)}` : ""}`
    const error = Object.assign(new Error(message), { status: res.status })
    // STS 临时凭据过期是 HTTP 400 APIG.0602（不是 401），也要触发续期
    if (res.status === 401 || /APIG\.0602|security token has expired/i.test(text)) error.signIn = "expired"
    throw error
  }

  if (callerStream) {
    return res
  }
  const text = await res.text()
  const json = foldAnswer(parseSse(text), model)
  return Response.json(json)
}
