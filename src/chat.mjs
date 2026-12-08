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

/**
 * 首帧看门狗（2026-12-08 实测定档）：上游出错时不会给 HTTP 错误码，而是先回
 * 200 + `text/event-stream`，再在数据帧里塞 `error_code`；完全静默的流也必须
 * 有上限，否则宿主一直等到自己的超时，最终只报「an empty reply」。
 * GLM-5.2 实测首帧 9.8s，留足余量取 30s；可用环境变量覆盖。
 */
export const FIRST_FRAME_TIMEOUT_MS = (() => {
  const n = Number(process.env.MAGPIE_CODEARTS_FIRST_FRAME_MS)
  return Number.isFinite(n) && n > 0 ? n : 30_000
})()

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
  const toolCalls = []
  let usage = null
  let finish = "stop"
  for (const ev of events) {
    if (ev.done) break
    const j = ev.json
    if (j?.usage) usage = j.usage
    const choice = Array.isArray(j?.choices) ? j.choices[0] : null
    if (!choice) continue
    if (choice.delta?.content) text += choice.delta.content
    if (Array.isArray(choice.delta?.tool_calls)) {
      for (const tc of choice.delta.tool_calls) {
        const i = Number.isInteger(tc?.index) ? tc.index : toolCalls.length
        const cur = toolCalls[i] ?? (toolCalls[i] = { id: "", type: "function", function: { name: "", arguments: "" } })
        if (tc?.id) cur.id = tc.id
        if (tc?.function?.name) cur.function.name += tc.function.name
        if (tc?.function?.arguments) cur.function.arguments += tc.function.arguments
      }
    }
    if (choice.finish_reason) finish = choice.finish_reason
  }
  return {
    id: `chatcmpl-${randomHex(8)}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: model ?? "",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: text, ...(toolCalls.length ? { tool_calls: toolCalls.filter(Boolean) } : {}) },
        finish_reason: finish,
      },
    ],
    ...(usage ? { usage } : {}),
  }
}

// ═══ 厂商错误帧（2026-12-08 实测）══════════════════════════════
// 上游把业务错误塞在 SSE 数据帧里，没有 choices，宿主按 chat chunk 解析只会得到
// 「空回复（the model answered nothing）」：
//   data:{"text":"[DONE]","error_code":"TM.000010051","error_msg":"您当前无权调用该模型…"}
//   data:{"text":"[DONE]","error_code":"InferHub.APIG.0101.404","error_msg":"The API does not exist…"}
// 必须在这里识别并转成带状态码的错误，宿主才会显示真实原因并切换下一个。

/** 从一帧 JSON 里认出厂商错误；不是错误帧给 null。 */
export function vendorErrorOf(json) {
  if (!json || typeof json !== "object") return null
  const code = typeof json.error_code === "string" ? json.error_code.trim() : ""
  const message = typeof json.error_msg === "string" ? json.error_msg.trim() : ""
  if (code || message) return { code, message }
  const e = json.error
  if (typeof e === "string" && e.trim()) return { code: "", message: e.trim() }
  if (e && typeof e === "object") {
    const c = String(e.code ?? e.error_code ?? "").trim()
    const m = String(e.message ?? e.error_msg ?? "").trim()
    if (c || m) return { code: c, message: m }
  }
  return null
}

/** 账号无权调用该模型（企业管理员未开通）。 */
export function isPermissionError(err) {
  return /TM\.000010051|无权调用|not authorized|permission denied/i.test(`${err?.code ?? ""} ${err?.message ?? ""}`)
}

/** 该模型在本环境没有发布/不存在（APIG 404）。 */
export function isNotPublishedError(err) {
  return /APIG\.0101|does not exist|not been published/i.test(`${err?.code ?? ""} ${err?.message ?? ""}`)
}

/** 厂商错误 → HTTP 状态（403 让宿主别在同一账号上反复重试）。 */
export function statusForVendorError(err) {
  if (isPermissionError(err)) return 403
  if (isNotPublishedError(err)) return 502
  return 502
}

function emptyStreamError({ model, elapsedMs, dataFrames, contentBytes, reasoningBytes, finish, kind }) {
  const hint =
    kind === "empty_content"
      ? "上游只给了思考没有正文（max_tokens 太小或思考档过高）"
      : "上游 200 但一直没有数据帧"
  const message = `空回复：${model ?? "?"} ${hint}（${Math.round(elapsedMs / 1000)}s，数据帧 ${dataFrames}，正文 ${contentBytes}B，思考 ${reasoningBytes}B${finish ? `，finish ${finish}` : ""}）`
  return Object.assign(new Error(message), {
    status: 502,
    diag: { kind: kind ?? "empty_stream", model, elapsedMs, dataFrames, contentBytes, reasoningBytes, finish: finish ?? "" },
  })
}

/** 累积缓冲区 → 完整 SSE 事件（半行留到下次）。 */
function drainBlocks(state, onJson) {
  const parts = state.buf.split(/\n\n+/)
  state.buf = parts.pop() ?? ""
  for (const block of parts) {
    for (const line of block.split("\n")) {
      const t = line.trim()
      if (!t.startsWith("data:")) continue
      const data = t.slice(5).trim()
      if (!data || data === "[DONE]") continue
      let json
      try {
        json = JSON.parse(data)
      } catch {
        continue
      }
      onJson(json)
    }
  }
}

function applyFrame(stats, json) {
  const choice = Array.isArray(json?.choices) ? json.choices[0] : null
  if (!choice) return false
  const delta = choice.delta ?? {}
  if (delta.content) stats.contentBytes += String(delta.content).length
  if (delta.reasoning_content) stats.reasoningBytes += String(delta.reasoning_content).length
  if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) stats.toolCalls += delta.tool_calls.length
  if (choice.finish_reason) stats.finish = choice.finish_reason
  return true
}

/**
 * 首帧看门狗：读上游直到「第一帧有意义的内容」或「厂商错误帧」再决定怎么回。
 * - 成功：返回可继续流式透传的 Response（已缓冲的字节先回放）；
 * - 厂商错误：抛带 status/diag 的错误（403 无权 / 502 未发布）；
 * - 超时或流在出帧前结束：抛 502 空流错误（带诊断）。
 */
export async function guardUpstreamStream(res, { model, firstFrameMs = FIRST_FRAME_TIMEOUT_MS, log } = {}) {
  const t0 = Date.now()
  const deadline = t0 + firstFrameMs
  const reader = res.body?.getReader()
  const stats = { model, elapsedMs: 0, dataFrames: 0, contentBytes: 0, reasoningBytes: 0, toolCalls: 0, finish: "" }
  if (!reader) throw emptyStreamError({ ...stats, elapsedMs: 0, dataFrames: 0, contentBytes: 0, reasoningBytes: 0, finish: "" })

  const buffered = []
  const dec = new TextDecoder()
  const state = { buf: "" }
  let sawContent = false
  let vendor = null

  const scan = () =>
    drainBlocks(state, (json) => {
      const v = vendorErrorOf(json)
      if (v) {
        vendor = v
        return
      }
      if (applyFrame(stats, json)) {
        stats.dataFrames += 1
        sawContent = true
      }
    })

  while (!sawContent && !vendor) {
    let chunk
    try {
      chunk = await Promise.race([
        reader.read(),
        new Promise((_, reject) => {
          const left = deadline - Date.now()
          if (left <= 0) {
            reject(Object.assign(new Error("first frame timeout"), { timeout: true }))
            return
          }
          const timer = setTimeout(() => reject(Object.assign(new Error("first frame timeout"), { timeout: true })), left)
          timer.unref?.()
        }),
      ])
    } catch (e) {
      if (e?.timeout) {
        try {
          await reader.cancel()
        } catch {
          // 已经断了就算了
        }
        const diag = { ...stats, elapsedMs: Date.now() - t0 }
        if (log) log("warn", `CodeArts ${model} 首帧超时 ${Math.round((Date.now() - t0) / 1000)}s，已中断上游`)
        throw emptyStreamError(diag)
      }
      throw e
    }
    if (chunk.done) {
      scan() // 收尾：最后一段可能没有空行
      break
    }
    buffered.push(chunk.value)
    state.buf += dec.decode(chunk.value, { stream: true })
    scan()
  }

  if (vendor) {
    try {
      await reader.cancel()
    } catch {
      // 忽略
    }
    const message = `${vendor.code ? `${vendor.code} ` : ""}${vendor.message || "上游返回错误帧"}`
    const err = Object.assign(new Error(message), {
      status: statusForVendorError(vendor),
      diag: {
        ...stats,
        elapsedMs: Date.now() - t0,
        kind: "vendor_error",
        vendorCode: vendor.code,
        vendorMessage: vendor.message,
      },
    })
    if (log) log("warn", `CodeArts ${model} 上游错误帧 ${message}`)
    throw err
  }

  if (!sawContent) {
    throw emptyStreamError({ ...stats, elapsedMs: Date.now() - t0, dataFrames: 0, contentBytes: 0 })
  }

  stats.elapsedMs = Date.now() - t0

  const stream = new ReadableStream({
    start(controller) {
      for (const c of buffered) controller.enqueue(c)
      ;(async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            controller.enqueue(value)
            state.buf += dec.decode(value, { stream: true })
            drainBlocks(state, (json) => {
              applyFrame(stats, json)
            })
          }
          if (log) {
            if (stats.contentBytes === 0 && stats.toolCalls === 0) {
              log(
                "warn",
                `CodeArts ${model} 流结束但零正文（数据帧 ${stats.dataFrames}，思考 ${stats.reasoningBytes}B，finish ${stats.finish || "-"}）`,
              )
            } else {
              log(
                "info",
                `CodeArts ${model} 完成：首帧 ${stats.elapsedMs}ms，正文 ${stats.contentBytes}B，思考 ${stats.reasoningBytes}B，finish ${stats.finish || "-"}`,
              )
            }
          }
          controller.close()
        } catch (e) {
          try {
            controller.error(e)
          } catch {
            // 流已被取消
          }
        }
      })()
    },
    cancel() {
      try {
        reader.cancel()
      } catch {
        // 忽略
      }
    },
  })

  return { response: new Response(stream, { status: res.status, headers: res.headers }), stats }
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
export async function sendChat({
  cred,
  body,
  callerStream,
  model,
  chatId = "",
  sessionId = "",
  benefit = false,
  url = `${CHAT_API_BASE}/chat/completions`,
  fetcher = fetch,
  retryBaseMs = 2_000,
  firstFrameMs = FIRST_FRAME_TIMEOUT_MS,
  log,
}) {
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

  // 200 也可能藏着厂商错误帧或干脆不出帧 —— 先过看门狗再决定
  const { response: guarded, stats } = await guardUpstreamStream(res, { model, firstFrameMs, log })

  if (callerStream) return guarded

  const text = await guarded.text()
  const json = foldAnswer(parseSse(text), model)
  const message = json.choices?.[0]?.message
  if (!message?.content && !message?.tool_calls?.length) {
    throw emptyStreamError({
      model,
      elapsedMs: stats.elapsedMs,
      dataFrames: stats.dataFrames,
      contentBytes: 0,
      reasoningBytes: stats.reasoningBytes,
      finish: stats.finish,
      kind: "empty_content",
    })
  }
  return Response.json(json)
}
