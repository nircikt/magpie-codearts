// src/chat.mjs —— 聊天请求改写 + 签名转发 + SSE 折叠（自研实现）
import { utf8, randomHex, sleep } from "./util.mjs"
import { signRequestHuawei } from "./sign.mjs"
import { CHAT_API_BASE } from "./api.mjs"
import {
  CHAT_USER_AGENT,
  GATEWAY_REFUSED_RE,
  SESSION_LIMIT_CODE,
  SESSION_LIMIT_RE,
  TRACE_QUEUE_URL,
  fallbackRequested,
  hostGuardError,
  queueInfoOf,
  sessionRetryDelayMs,
} from "./internal.mjs"

export const MAX_OUTPUT_TOKENS = 65_536
// 签名请求体上限：>12MB 时 APIG 先收完全部数据再回 401 `body too large`（看着像签名错），
// 实测要等 30 秒。本地先判，直接 413，省掉那 30 秒和一次白跑。
export const MAX_SIGNED_BODY = 12 * 1024 * 1024
const TOOL_NAME_LIMIT = 64
const NO_THINKING = new Set(["none", "off", "disabled"])
// 网关按 x-ot-session-id 区分会话：不带这个头的请求 = 独立会话（只占约 1 分钟），
// 一分钟内三次就占满账号的 3 个槽 —— 必须每账号一个稳定值。
const SESSION_HEADER = "x-ot-session-id"
// 华为 WAF 对 `magpie/…`/`opencode/…` UA 回 403 TM.00000001；用官方 Agent 的 UA（internal.mjs 常量）。
const CHAT_UA = CHAT_USER_AGENT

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

/** 首帧之后的空闲看门狗：上游挂死（出过帧但不再发）时不能陪它等到宿主超时。 */
export const IDLE_STREAM_MS = (() => {
  const n = Number(process.env.MAGPIE_CODEARTS_IDLE_MS)
  return Number.isFinite(n) && n > 0 ? n : 60_000
})()

/** 连接阶段超时：只保「等响应头」，响应头一到就清掉（可能连长流一起掐）。 */
export const CONNECT_TIMEOUT_MS = 30_000

/** 签名返回的 Map → 可发送的 Headers（去掉 host，补会话头）。 */
function signHeaders(signed, sessionId) {
  const headers = new Headers()
  signed.forEach((v, k) => {
    if (k !== "host") headers.set(k, v)
  })
  if (sessionId) headers.set(SESSION_HEADER, sessionId)
  return headers
}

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
export function reshapeChatBody(parsed, { thinking = true, level = "", variants = null } = {}) {
  if (!parsed || typeof parsed.model !== "string" || !Array.isArray(parsed.messages)) return null
  const body = { ...parsed, model: upstreamModelId(parsed.model) }

  const spoken = typeof body.reasoning_effort === "string" ? body.reasoning_effort.trim().toLowerCase() : ""
  // 服务端公布的档位（`/v1/model/thinking-variants`）：模型没列的档位直接丢弃，防 400
  const modelVariants = variants && typeof variants === "object" ? variants[body.model] : null
  const supported = (lvl) => !Array.isArray(modelVariants) || !modelVariants.length || modelVariants.includes(lvl)
  const wanted = String(level ?? "").trim().toLowerCase()
  if (spoken) {
    if (NO_THINKING.has(spoken)) {
      delete body.reasoning_effort
      if (body.thinking === undefined) body.thinking = { type: "disabled" }
    } else if (!supported(spoken)) {
      delete body.reasoning_effort
      if (body.thinking === undefined) body.thinking = { type: "enabled" }
    }
  } else if (body.thinking === undefined) {
    // 网关认的是对象形状 {type:"enabled"|"disabled"}；字符串会被拒
    body.thinking = thinking ? { type: "enabled" } : { type: "disabled" }
    if (thinking && wanted && supported(wanted)) body.reasoning_effort = wanted
  }
  // 显式关思考时带 reasoning_effort 会互相打架：上游按 disabled 走，档位字段删掉
  if (body.thinking && typeof body.thinking === "object" && body.thinking.type === "disabled" && body.reasoning_effort) {
    delete body.reasoning_effort
  }

  for (const k of ["max_tokens", "max_completion_tokens"]) {
    if (typeof body[k] === "number" && body[k] > MAX_OUTPUT_TOKENS) body[k] = MAX_OUTPUT_TOKENS
  }
  // 网关只认 max_tokens：OpenAI 新参数 max_completion_tokens 直接透传会 400 unknown param，
// 归一到 max_tokens（调用方没写 max_tokens 时），否则删掉
  if (typeof body.max_completion_tokens === "number") {
    if (typeof body.max_tokens !== "number") body.max_tokens = body.max_completion_tokens
    delete body.max_completion_tokens
  }

  // 大陆站对任何非空 `stop` 一律 400 InferHub.001001005.400 —— 直接删，
  // 让「能跑」优先于「能停」（上游同样处理）。
  delete body.stop

  // GLM 系 + 带 tools：上游把工具参数攒到最后一次性发，网关 60s 空闲会断流。
  // 注入 tool_stream 让它边生成边发；模型不接受时 sendChat 会去掉重发。
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0
  if (hasTools && body.tool_stream === undefined && /glm/i.test(body.model)) {
    body.tool_stream = true
  }

  const names = shortenToolNames(body)
  body.stream = true
  return { body, names }
}

/** 工具名可写位置（网关只认 tools[].function.name，历史里的也要一起改）。 */
function toolNameSlots(body) {
  const slots = []
  for (const tool of Array.isArray(body.tools) ? body.tools : []) {
    if (typeof tool?.function?.name === "string") slots.push(tool.function)
    if (typeof tool?.name === "string" && !tool?.function) slots.push(tool)
  }
  for (const fn of Array.isArray(body.functions) ? body.functions : []) {
    if (typeof fn?.name === "string") slots.push(fn)
  }
  const choice = body.tool_choice?.function ?? body.function_call
  if (choice && typeof choice.name === "string") slots.push(choice)
  for (const msg of Array.isArray(body.messages) ? body.messages : []) {
    for (const tc of Array.isArray(msg?.tool_calls) ? msg.tool_calls : []) {
      if (typeof tc?.function?.name === "string") slots.push(tc.function)
    }
    if ((msg?.role === "tool" || msg?.role === "function") && typeof msg.name === "string") {
      slots.push(msg)
    }
  }
  return slots
}

/**
 * 工具名超过 64 字符会被网关 413（InferHub.001001017.413）。
 * 截断成 `前55 + "_" + sha-ish8`：既是合法名，也能从短名反推回原名（回填用）。
 * 返回 Map<短名, 原名>；没截断返回 null。
 */
export function shortenToolNames(body) {
  const slots = toolNameSlots(body)
  if (!slots.length) return null
  const taken = new Set(slots.map((s) => s.name))
  const map = new Map()
  for (const slot of slots) {
    const name = slot.name
    if (name.length <= TOOL_NAME_LIMIT) continue
    let short = map.get(keyOfShort(name))
    if (!short) {
      short = makeShortName(name, taken)
      map.set(keyOfShort(name), short)
      map.set(short, name)
      taken.add(short)
    }
    slot.name = short
  }
  // 只留 短名→原名 方向
  for (const [k, v] of [...map]) if (v.length <= TOOL_NAME_LIMIT) map.delete(k)
  return map.size ? map : null
}

const keyOfShort = (full) => `#full#${full}`

function makeShortName(name, taken) {
  const digest = Array.from(utf8(name)).reduce((h, b) => (h * 31 + b) >>> 0, 7).toString(16).padStart(8, "0")
  for (let salt = 0; salt < 8; salt++) {
    const tail = salt ? `${digest}${salt}`.slice(-8) : digest
    const candidate = `${name.slice(0, TOOL_NAME_LIMIT - 9)}_${tail}`
    if (!taken.has(candidate)) return candidate
  }
  return `${name.slice(0, TOOL_NAME_LIMIT - 9)}_${digest}`
}

/** 流式回复里的截断工具名 → 原名（只在真的截断过时才走重打包路径）。 */
export function restoreToolNamesInStream(response, map) {
  if (!map?.size || !response.body) return response
  const dec = new TextDecoder()
  const enc = new TextEncoder()
  const acc = new Map() // tool index → 已累积的短名
  let buf = ""
  const body = response.body.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        buf += dec.decode(chunk, { stream: true })
        const parts = buf.split(/\r?\n\r?\n+/)
        buf = parts.pop() ?? ""
        if (!parts.length) return
        const out = []
        for (const block of parts) {
          const lines = block.split(/\r?\n/).map((line) => {
            if (!line.startsWith("data:")) return line
            const data = line.slice(5).trim()
            if (!data || data === "[DONE]") return line
            let json
            try {
              json = JSON.parse(data)
            } catch {
              return line
            }
            const calls = json?.choices?.[0]?.delta?.tool_calls
            if (!Array.isArray(calls) || !calls.length) return line
            let changed = false
            for (const tc of calls) {
              const i = Number.isInteger(tc?.index) ? tc.index : 0
              const piece = tc?.function?.name
              if (typeof piece !== "string" || !piece) continue
              const seen = (acc.get(i) ?? "") + piece
              acc.set(i, seen)
              const full = map.get(seen)
              if (full) {
                // 整名已到齐：把这一帧的名字换成原名的对应片段
                const before = seen.length - piece.length
                tc.function.name = full.slice(before)
                changed = true
              }
            }
            return changed ? `data:${JSON.stringify(json)}` : line
          })
          out.push(lines.join("\n"))
        }
        controller.enqueue(enc.encode(`${out.join("\n\n")}\n\n`))
      },
      flush(controller) {
        if (buf) controller.enqueue(enc.encode(buf))
      },
    }),
  )
  const headers = new Headers(response.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  return new Response(body, { status: response.status, headers })
}

/** SSE 文本 → 事件数组（data: 行，[DONE] 收尾）。 */
export function parseSse(text) {
  const events = []
  // CRLF 兼容：上游/代理可能把空行发成 \r\n\r\n，只认 \n\n 会整段解析不出帧
  for (const block of String(text ?? "").split(/\r?\n\r?\n+/)) {
    for (const line of block.split(/\r?\n/)) {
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
  let sawFinish = false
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
    if (choice.finish_reason) {
      finish = choice.finish_reason
      sawFinish = true
    }
  }
  // 上游没给 finish 帧但折出了工具调用：finish 必须是 tool_calls，否则调用方不会执行工具
  if (!sawFinish && toolCalls.length) finish = "tool_calls"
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

/** 文本模型收到图片：上游只认 multimodalModels 声明的模型（内部通道模型表）。 */
export function isNotMultimodalError(err) {
  return /InferHub\.001001020\.406|not multimodal/i.test(`${err?.code ?? ""} ${err?.message ?? ""}`)
}

/** 厂商错误 → HTTP 状态（403 让宿主别在同一账号上反复重试）。 */
export function statusForVendorError(err) {
  // 内容审核（InferHub.ModelArts.81011.403）是请求内容问题，换账号/重试无意义 → 400 kept
  if (isContentFilter(`${err?.code ?? ""} ${err?.message ?? ""}`)) return 400
  if (isPermissionError(err)) return 403
  if (isNotPublishedError(err)) return 502
  if (isNotMultimodalError(err)) return 400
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
  const parts = state.buf.split(/\r?\n\r?\n+/)
  state.buf = parts.pop() ?? ""
  for (const block of parts) {
    for (const line of block.split(/\r?\n/)) {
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
  // usage 帧（include_usage 末帧）：记到 stats，供本机用量统计
  const usage = json?.usage
  if (usage && typeof usage === "object") {
    stats.usage = {
      prompt: Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0,
      completion: Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0,
    }
  }
  if (!choice) return false
  const delta = choice.delta ?? {}
  const content = typeof delta.content === "string" ? delta.content : ""
  const reasoning = typeof delta.reasoning_content === "string" ? delta.reasoning_content : ""
  const tools = Array.isArray(delta.tool_calls) ? delta.tool_calls : []
  if (content) stats.contentBytes += content.length
  if (reasoning) stats.reasoningBytes += reasoning.length
  if (tools.length) stats.toolCalls += tools.length
  if (choice.finish_reason) stats.finish = choice.finish_reason
  // 只有 role / finish_reason 的首帧不算「有意义内容」：否则 0B 空回复会冒充成功。
  return Boolean(content || reasoning || tools.length)
}

/**
 * 首帧看门狗：读上游直到「第一帧有意义的内容」或「厂商错误帧」再决定怎么回。
 * - 成功：返回可继续流式透传的 Response（已缓冲的字节先回放）；
 * - 厂商错误：抛带 status/diag 的错误（403 无权 / 502 未发布）；
 * - 超时或流在出帧前结束：抛 502 空流错误（带诊断）。
 */
export async function guardUpstreamStream(res, { model, firstFrameMs = FIRST_FRAME_TIMEOUT_MS, idleMs = IDLE_STREAM_MS, log } = {}) {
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
          // 空闲看门狗只认「真实数据帧」续期：keepalive/心跳注释不算，
          // 否则上游挂死但一直发 ping 时永远等不到超时（skill C4）。
          let lastDataAt = Date.now()
          for (;;) {
            let idleTimer
            const idle = new Promise((_, reject) => {
              const left = idleMs - (Date.now() - lastDataAt)
              if (left <= 0) {
                reject(Object.assign(new Error("stream idle"), { idle: true }))
                return
              }
              idleTimer = setTimeout(() => reject(Object.assign(new Error("stream idle"), { idle: true })), left)
              idleTimer.unref?.()
            })
            let chunk
            try {
              chunk = await Promise.race([reader.read(), idle])
            } catch (e) {
              if (e?.idle) {
                try {
                  await reader.cancel()
                } catch {
                  // 已断就算了
                }
                if (log) log("warn", `CodeArts ${model} 流空闲 ${(idleMs / 1000).toFixed(1)}s 无数据帧，已中断上游`)
                controller.error(
                  Object.assign(new Error(`CodeArts ${model} 流中断：${(idleMs / 1000).toFixed(1)}s 无数据帧（上游挂死）`), {
                    status: 502,
                    diag: { ...stats, kind: "stream_idle", elapsedMs: Date.now() - t0 },
                  }),
                )
                return
              }
              throw e
            } finally {
              clearTimeout(idleTimer)
            }
            const { done, value } = chunk
            if (done) break
            controller.enqueue(value)
            const decoded = dec.decode(value, { stream: true })
            state.buf += decoded
            drainBlocks(state, (json) => {
              if (applyFrame(stats, json)) lastDataAt = Date.now()
            })
            // 提前收到 [DONE]：主动 cancel 归还连接，别陪上游把空连接挂到它自己关闭
            if (/data:\s*\[DONE\]/.test(decoded)) {
              try {
                await reader.cancel()
              } catch {
                // 忽略
              }
              break
            }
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

  // 读/缓冲过上游 body 后重建 Response，必须删压缩与定长头（U2）
  const headers = new Headers(res.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  return { response: new Response(stream, { status: res.status, headers }), stats }
}

/** 400 里点名哪个参数不被接受 → 要删的键（没有就返回 null）。 */
export function paramToDrop(text, body = {}) {
  const t = String(text ?? "")
  if (!/400|InferHub\.001|invalid|not support|unknown/i.test(t)) return null
  if (/\bthinking\b/i.test(t) && "thinking" in body) return ["thinking"]
  if (/tool_stream/i.test(t) && "tool_stream" in body) return ["tool_stream"]
  if (/reasoning_effort/i.test(t) && "reasoning_effort" in body) return ["reasoning_effort"]
  if (/stream_options|include_usage/i.test(t) && "stream_options" in body) return ["stream_options"]
  return null
}

const ERROR_HINTS = {
  401: "CodeArts 登录已失效",
  403: "CodeArts 网关拒绝了这个请求（网络繁忙或权限不足）",
  429: "CodeArts 会话被限流（同时进行的会话过多），稍后重试",
}

/** 内容审核拒绝：这是请求内容的问题，换账号/续期都没用。 */
export function isContentFilter(text) {
  return /InferHub\.ModelArts\.81011|content[_\s-]?filter|内容审核|违规内容/i.test(String(text ?? ""))
}

/** 余额/积分耗尽：网关按错误体文案分类，必须带「余额不足/耗尽」这类词，
 *  否则会被当普通 429 指数重试放大成 30–50s 挂死（skill A3）。 */
export function isBrokeError(text) {
  return /余额不足|积分不足|积分已耗尽|额度不足|额度用尽|insufficient (balance|credit|quota)|quota (exhausted|exceeded)|arrears|欠费/i.test(String(text ?? ""))
}

/** 会话并发上限：上游返回 400 TM.00001041，宿主按错误文案分类时不能落到「额度用尽」。 */
export function isSessionLimitError(text) {
  return SESSION_LIMIT_RE.test(String(text ?? ""))
}

/**
 * 上游 HTTP 错误 → 带 magpie 语义的错误。
 *
 * 三处必须分开（否则好账号会被批量标失效）：
 * - `403 TM.00000001` 是 WAF「网络繁忙」，不是登录过期 → 503 + kept，让宿主换账号；
 * - 内容审核拒绝 → 400，先于 401/403 判；
 * - `APIG.0602` 等临时凭据过期是 **400** 不是 401，也要续期。
 * 429 必带 Retry-After（秒）；余额耗尽 → 402 + kept + 文案带「余额不足」。
 */
export function upstreamErrorOf(status, text, { retryAfter } = {}) {
  const raw = String(text ?? "")
  const hint = ERROR_HINTS[status] ?? `CodeArts 上游错误 HTTP ${status}`
  const detail = raw ? `：${raw.slice(0, 300)}` : ""
  if (isContentFilter(raw)) {
    return Object.assign(new Error(`CodeArts 内容审核拒绝${detail}`), {
      status: 400,
      signIn: "kept",
      diag: { kind: "content_filter", vendorCode: "InferHub.ModelArts.81011" },
    })
  }
  if (isSessionLimitError(raw)) {
    const sec = Number(retryAfter)
    return Object.assign(new Error(`CodeArts 并发会话数已达上限（3个），请稍后重试或关闭其他会话${detail}`), {
      status: 429,
      signIn: "kept",
      retryAfter: Number.isFinite(sec) && sec > 0 ? Math.ceil(sec) : 5,
      diag: { kind: "session_limit", vendorCode: SESSION_LIMIT_CODE },
    })
  }
  if (isBrokeError(raw)) {
    return Object.assign(new Error(`CodeArts 余额不足（积分已耗尽），请充值或换账号${detail}`), {
      status: 402,
      signIn: "kept",
      diag: { kind: "insufficient_balance" },
    })
  }
  if (status === 403 && /TM\.00000001|网络繁忙/i.test(raw)) {
    return Object.assign(new Error(`CodeArts 网关暂时繁忙（WAF 拒绝，非登录问题）${detail}`), {
      status: 503,
      signIn: "kept",
      diag: { kind: "waf_busy", vendorCode: "TM.00000001" },
    })
  }
  const error = Object.assign(new Error(`${hint}${detail}`), { status })
  if (status === 429) {
    const sec = Number(retryAfter)
    error.retryAfter = Number.isFinite(sec) && sec > 0 ? Math.ceil(sec) : 5
    error.message = `${hint}（Retry-After ${error.retryAfter}s）${detail}`
    error.signIn = "kept"
  }
  // STS 临时凭据过期是 HTTP 400 APIG.0602（不是 401），也要触发续期
  if (status === 401 || /APIG\.0602|security token has expired/i.test(raw)) {
    error.signIn = "expired"
  } else if (status === 403) {
    error.signIn = "kept"
  }
  return error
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
  idleMs = IDLE_STREAM_MS,
  userAgent = "",
  retryBudgetMs = 150_000,
  onUsage = null,
  names = null,
  log,
  signal,
  fallback = false,
  queueBudgetMs = 300_000,
}) {
  // 只序列化一次：签名与发送必须是同一串字节，否则 x-sdk-content-sha256 对不上
  const buildPayload = (b) => utf8(JSON.stringify(b))
  const retryDeadline = Date.now() + retryBudgetMs

  // 会话占满（TM.00001041）是瞬态：厂商限 3 个并发会话，等它空出来再发。
  /** 签名并发送一次（含会话占用重试）。返回 {res, text?}。 */
  const dispatch = async (chatBody) => {
    // 凭据只签本站允许的主机（snap-access / opengw；国际站凭据只签国际主机），
    // 在凭据发出前就拒绝，不跟随重定向（发往其他地址会被平台拒绝并泄露凭据风险）。
    const guard = hostGuardError(url, cred?.station === "international" ? "international" : "mainland")
    if (guard) throw guard
    const payload = buildPayload(chatBody)
    // >12MB 时 APIG 会等收完全部数据才回 401 `body too large`（伪装成签名错），
    // 本地先拦成 413，别让调用方白等 30 秒。
    if (payload.length > MAX_SIGNED_BODY) {
      throw Object.assign(
        new Error(`请求体 ${(payload.length / 1048576).toFixed(1)}MB 超过 CodeArts 上限 12MB，请压缩上下文`),
        { status: 413, signIn: "kept", diag: { kind: "body_too_large" } },
      )
    }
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
    headers.set("user-agent", String(userAgent || CHAT_UA))
    headers.set("x-snap-traceid", randomHex(16))
    headers.set("x-ot-trace-id", randomHex(16))
    headers.set("x-ot-span-id", randomHex(8))
    if (chatId) headers.set("Chat-Id", chatId)
    if (sessionId) headers.set("Session-Id", sessionId)
    // 决定「占哪个会话槽」的就是这个头
    if (sessionId) headers.set(SESSION_HEADER, sessionId)

    let res
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) throw Object.assign(new Error("请求已取消"), { status: 499, signIn: "kept" })
      // 调用方取消要真正传到上游 fetch，否则上游继续生成继续计费；
      // 连接超时只保响应头阶段，头一到就清 timer（AbortSignal.timeout 会连长流一起掐）。
      const ctl = new AbortController()
      const onAbort = () => ctl.abort(signal.reason)
      signal?.addEventListener("abort", onAbort, { once: true })
      const timer = setTimeout(() => ctl.abort(Object.assign(new Error("连接 CodeArts 上游超时"), { timeout: true })), CONNECT_TIMEOUT_MS)
      try {
        res = await fetcher(url, { method: "POST", headers, body: payload, redirect: "error", signal: ctl.signal })
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener?.("abort", onAbort)
      }
      if (res.ok || attempt >= 5) break
      const text = await res.clone().text().catch(() => "")
      if (!SESSION_LIMIT_RE.test(text)) break
      // 有后备候选时立刻透传 429 让宿主换号，不再干等最多 30s
      if (fallback) break
      const wait = Math.min(15_000, sessionRetryDelayMs(attempt))
      if (Date.now() + wait > retryDeadline) break
      await sleep(wait, signal)
    }
    if (res.ok) return { res }
    return { res, text: await res.text().catch(() => ""), retryAfter: res.headers.get("retry-after") }
  }

  /** 在网关队列里等到被 promoted（官方客户端行为），退出前 DELETE 掉排队记录。 */
  const waitInQueue = async (info) => {
    const deadline = Date.now() + queueBudgetMs
    let after = info.retryAfter
    const leave = async () => {
      try {
        const s = await signRequestHuawei(cred.access_key_id, cred.secret_access_key, cred.security_token, "DELETE", TRACE_QUEUE_URL(info.traceId), new Uint8Array(), { Agent_Type: "PromptCenter", "X-Language": "zh-cn" })
        await fetcher(TRACE_QUEUE_URL(info.traceId), { method: "DELETE", headers: signHeaders(s, sessionId), signal: AbortSignal.timeout(20_000), redirect: "error" })
      } catch { /* 退出失败不阻塞主流程 */ }
    }
    for (;;) {
      if (Date.now() + after * 1000 > deadline) {
        await leave()
        return "gone"
      }
      await sleep(after * 1000, signal)
      let body = null
      try {
        const s = await signRequestHuawei(cred.access_key_id, cred.secret_access_key, cred.security_token, "GET", TRACE_QUEUE_URL(info.traceId), new Uint8Array(), { Agent_Type: "PromptCenter", "X-Language": "zh-cn" })
        const r = await fetcher(TRACE_QUEUE_URL(info.traceId), { method: "GET", headers: signHeaders(s, sessionId), signal: AbortSignal.timeout(Math.min(30_000, deadline - Date.now())), redirect: "error" })
        const t = await r.text().catch(() => "")
        try { body = t ? JSON.parse(t) : null } catch { body = null }
        if (!r.ok && !body?.status) throw new Error(`HTTP ${r.status}`)
      } catch (e) {
        if (signal?.aborted) { await leave(); throw e }
        continue
      }
      const status = String(body?.status ?? "queued")
      if (status === "promoted") return "promoted"
      if (status === "not_found" || status === "error") return "gone"
      after = Number(body?.retry_after) || after
    }
  }

  // 模型不接受某个参数时（thinking / tool_stream / reasoning_effort / stream_options）上游回 400，
  // 去掉那个参数重发一次 —— 总比让整条请求失败好（上游同样兜底）。
  let chatBody = body
  // 调用方要 usage：OpenAI 协议默认不发，必须显式 include_usage（宿主计费/显示依赖它）；
  // 非流式折叠同样依赖末帧 usage，所以两种形态都注入
  if (chatBody.stream_options === undefined) {
    chatBody = { ...chatBody, stream_options: { include_usage: true } }
  }
  let outcome
  for (let pass = 0; ; pass++) {
    outcome = await dispatch(chatBody)
    if (outcome.res.ok || pass >= 2) break
    // 网关排队（429 + queue-status: queued）：有后备候选就立即退出队列回 503 + Retry-After，
    // 让宿主改问下一个账号/成员；没有后备就按官方客户端方式在队列里等 promoted。
    const queued = queueInfoOf(outcome.res.headers)
    if (queued && !fallback) {
      const waited = await waitInQueue(queued)
      if (waited === "promoted") continue
      if (waited === "gone") {
        throw Object.assign(new Error(`CodeArts 排队已失效（trace ${queued.traceId}），请稍后重试`), {
          status: 503,
          signIn: "kept",
          retryAfter: queued.retryAfter,
          diag: { kind: "queue_gone", vendorCode: "queue-status: queued" },
        })
      }
    }
    if (queued && fallback) {
      throw Object.assign(new Error(`CodeArts 已进入网关队列（trace ${queued.traceId}）；有后备候选，请 ${queued.retryAfter}s 后重试`), {
        status: 503,
        signIn: "kept",
        retryAfter: queued.retryAfter,
        diag: { kind: "queue_skipped", vendorCode: "queue-status: queued" },
      })
    }
    const drop = paramToDrop(outcome.text, chatBody)
    if (!drop) break
    if (log) log("info", `CodeArts ${model} 上游不接受 ${drop.join("/")}，去掉后重发`)
    const next = { ...chatBody }
    for (const k of drop) delete next[k]
    chatBody = next
  }
  if (!outcome.res.ok) throw upstreamErrorOf(outcome.res.status, outcome.text, { retryAfter: outcome.retryAfter })
  const res = outcome.res

  // 200 也可能藏着厂商错误帧或干脆不出帧 —— 先过看门狗再决定
  const { response: guarded, stats } = await guardUpstreamStream(res, { model, firstFrameMs, idleMs, log })
  if (typeof onUsage === "function" && stats.usage) {
    try {
      onUsage(stats.usage)
    } catch {
      // 统计回调失败不影响响应
    }
  }

  // 工具名被截断过才重打包（罕见路径）；否则原样直通，零额外开销
  const streamed = names?.size ? restoreToolNamesInStream(guarded, names) : guarded

  if (callerStream) return streamed

  const text = await streamed.text()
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
