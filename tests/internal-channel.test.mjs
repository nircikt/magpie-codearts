// 官网内部通道/风控绕过回归（陷阱 #597，0.3.15 收口）
// 覆盖：主机白名单（snap-access/opengw，国际站只签 snap-access）、sendChat 主机守卫、
// 网关排队（429 + queue-status）、会话忙退避（TM.00001041）、多模态错误映射、
// 内部多模态模型表、退避/队列纯函数。全部用注入 fetcher/mock，不打真实上游。
import assert from "node:assert/strict"
import test from "node:test"

import {
  SNAP_HOST_CN,
  OPENGW_HOST_CN,
  SNAP_HOST_INTL,
  signedHostsOf,
  isSignedHost,
  hostGuardError,
  MULTIMODAL_MODEL_IDS,
  SESSION_LIMIT_RE,
  GATEWAY_REFUSED_RE,
  queueInfoOf,
  TRACE_QUEUE_URL,
  fallbackRequested,
  sessionRetryDelayMs,
  isDatedModel,
} from "../src/internal.mjs"
import { sendChat, reshapeChatBody, isNotMultimodalError, statusForVendorError } from "../src/chat.mjs"
import { toModelEntry, staticModels, CATALOG } from "../src/models.mjs"

const cred = { access_key_id: "AK", secret_access_key: "SK", security_token: "ST" }

function sseResponse(frames) {
  return new Response(frames.join("\n\n") + "\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })
}

function okStream() {
  const body = [
    'data: {"choices":[{"delta":{"content":"收"}}]}',
    'data: {"choices":[{"delta":{"content":"到"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}',
    "data: [DONE]",
    "",
  ].join("\n\n")
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

/** 网关排队：429 + queue-status: queued + trace-id + retry-after。 */
function queued429(traceId = "trace-1", retryAfter = "1") {
  return new Response('{"error_code":"queue","error_msg":"请求已进入队列"}', {
    status: 429,
    headers: { "queue-status": "queued", "trace-id": traceId, "retry-after": retryAfter },
  })
}

// ═══ 主机白名单：国内站只签 snap-access + opengw ═════════════════

test("主机白名单（国内站）：signedHostsOf 含 snap-access/opengw，其他主机一律拒绝", () => {
  const hosts = signedHostsOf("mainland")
  assert.ok(hosts.includes(new URL(SNAP_HOST_CN).host), "国内站白名单含 snap-access")
  assert.ok(hosts.includes(new URL(OPENGW_HOST_CN).host), "国内站白名单含 opengw")
  assert.equal(hosts.length, 2, "国内站白名单恰好两个主机")

  for (const u of [SNAP_HOST_CN, OPENGW_HOST_CN]) {
    assert.equal(isSignedHost(u, "mainland"), true, `${u} 国内站可签`)
  }
  // 其他主机（含国际站主机、IAM、外站）国内凭据一律不签
  for (const u of [SNAP_HOST_INTL, "https://iam.cn-north-4.myhuaweicloud.com", "https://example.com/api"]) {
    assert.equal(isSignedHost(u, "mainland"), false, `${u} 国内站拒绝`)
    const err = hostGuardError(u, "mainland")
    assert.equal(err.status, 403, `${u} → 403`)
    assert.equal(err.signIn, "kept", `${u} → kept（不是登录失效）`)
    assert.equal(err.diag.kind, "host_not_allowed", `${u} → diag.host_not_allowed`)
    assert.match(err.message, /签名\/发送/, "错误文案说明拒绝的是签名/发送")
  }
  // 非法/空 URL 也拒绝
  assert.equal(isSignedHost("", "mainland"), false)
  assert.equal(hostGuardError("not-a-url", "mainland").status, 403)
})

test("主机白名单（国内站）：允许主机 hostGuardError 返回 null（不拦）", () => {
  assert.equal(hostGuardError(`${SNAP_HOST_CN}/api/v2/chat/completions`, "mainland"), null)
  assert.equal(hostGuardError(`${OPENGW_HOST_CN}/api/v1/benefit/claim`, "mainland"), null)
})

test("主机白名单（国际站）：只签 snap-access.ap-southeast-1，国内主机被拒", () => {
  const hosts = signedHostsOf("international")
  assert.deepEqual(hosts, ["snap-access.ap-southeast-1.myhuaweicloud.com"], "国际站白名单只有一个主机")

  assert.equal(isSignedHost(SNAP_HOST_INTL, "international"), true)
  assert.equal(hostGuardError(`${SNAP_HOST_INTL}/api/v2/chat/completions`, "international"), null)

  for (const u of [SNAP_HOST_CN, OPENGW_HOST_CN]) {
    assert.equal(isSignedHost(u, "international"), false, `${u} 国际站拒绝`)
    const err = hostGuardError(u, "international")
    assert.equal(err.status, 403)
    assert.equal(err.diag.kind, "host_not_allowed")
  }
})

// ═══ sendChat 主机守卫：签名/发送前拦截，零上游调用 ═════════════

test("sendChat 主机守卫：非白名单 URL 在 fetcher 收到请求前抛 host_not_allowed（零上游调用）", async () => {
  let calls = 0
  const fetcher = () => {
    calls += 1
    throw new Error("不应被调用：守卫必须在 fetch 前拦截")
  }
  const { body } = reshapeChatBody({ model: "codearts/GLM-5.2", messages: [{ role: "user", content: "hi" }] })
  await assert.rejects(
    () => sendChat({
      cred, body, callerStream: false, model: "GLM-5.2", fetcher,
      url: "https://evil.example.com/v1/chat/completions",
    }),
    (e) => {
      assert.equal(e.status, 403)
      assert.equal(e.signIn, "kept")
      assert.equal(e.diag.kind, "host_not_allowed")
      assert.match(e.message, /evil\.example\.com/, "报错点名被拒主机")
      return true
    },
  )
  assert.equal(calls, 0, "守卫抛出前 fetcher 零调用")
})

test("sendChat 主机守卫：国际站凭据不签国内 snap-access（零上游调用）", async () => {
  let calls = 0
  const fetcher = () => {
    calls += 1
    throw new Error("不应被调用：国际站凭据不得发往国内主机")
  }
  const { body } = reshapeChatBody({ model: "codearts/GLM-5.2", messages: [{ role: "user", content: "hi" }] })
  await assert.rejects(
    () => sendChat({
      cred: { ...cred, station: "international" },
      body, callerStream: false, model: "GLM-5.2", fetcher,
    }),
    (e) => {
      assert.equal(e.status, 403)
      assert.equal(e.diag.kind, "host_not_allowed")
      return true
    },
  )
  assert.equal(calls, 0)
})

// ═══ 网关排队：429 + queue-status: queued ══════════════════════

test("队列：有后备（fallback=true）→ 立即 503 queue_skipped + Retry-After，不轮询不重发", async () => {
  const calls = { post: 0, get: 0, del: 0 }
  const fetcher = async (url, init) => {
    const method = init?.method
    if (method === "GET") calls.get += 1
    else if (method === "DELETE") calls.del += 1
    else { calls.post += 1; return queued429("trace-skip") }
  }
  const { body } = reshapeChatBody({ model: "codearts/GLM-5.2", messages: [{ role: "user", content: "hi" }] })
  await assert.rejects(
    () => sendChat({ cred, body, callerStream: false, model: "GLM-5.2", fetcher, fallback: true }),
    (e) => {
      assert.equal(e.status, 503)
      assert.equal(e.diag.kind, "queue_skipped")
      assert.equal(e.diag.vendorCode, "queue-status: queued")
      assert.equal(e.retryAfter, 1, "Retry-After 透出排队头")
      assert.match(e.message, /trace-skip/, "报错点名 trace-id")
      return true
    },
  )
  assert.equal(calls.post, 1, "只发一次 POST，不重发")
  assert.equal(calls.get, 0, "有后备不进队列，零 GET")
  assert.equal(calls.del, 0, "未进队列不调 DELETE")
})

test("队列：无后备（fallback=false）→ GET 轮询等到 promoted 后重发 POST 成功", async () => {
  const calls = { post: 0, get: 0, del: 0 }
  let queueGets = 0
  const fetcher = async (url, init) => {
    const method = init?.method
    if (method === "GET") {
      calls.get += 1
      queueGets += 1
      return new Response(JSON.stringify(queueGets === 1 ? { status: "queued", retry_after: 1 } : { status: "promoted" }), { status: 200 })
    }
    if (method === "DELETE") { calls.del += 1; return new Response("{}", { status: 200 }) }
    calls.post += 1
    return calls.post === 1 ? queued429("trace-wait") : okStream()
  }
  const { body } = reshapeChatBody({ model: "codearts/GLM-5.2", messages: [{ role: "user", content: "hi" }] })
  const res = await sendChat({ cred, body, callerStream: false, model: "GLM-5.2", fetcher, fallback: false })
  assert.equal(res.status, 200)
  const json = await res.json()
  assert.equal(json.choices[0].message.content, "收到", "promoted 后重发 POST 成功")
  assert.equal(calls.post, 2, "首次 429 + promoted 后重发共两次 POST")
  assert.ok(calls.get >= 2, `GET 轮询被调用（${calls.get} 次）`)
  assert.equal(calls.del, 0, "被 promote 直接出队，不调 DELETE")
})

test("队列：无后备且排队超预算 → 503 queue_gone，离开时调 DELETE", async () => {
  const calls = { post: 0, get: 0, del: 0 }
  const fetcher = async (url, init) => {
    const method = init?.method
    if (method === "GET") { calls.get += 1; return new Response(JSON.stringify({ status: "queued" }), { status: 200 }) }
    if (method === "DELETE") {
      calls.del += 1
      assert.equal(url, TRACE_QUEUE_URL("trace-gone"), "DELETE 打到队列退出端点")
      return new Response("{}", { status: 200 })
    }
    calls.post += 1
    return queued429("trace-gone")
  }
  const { body } = reshapeChatBody({ model: "codearts/GLM-5.2", messages: [{ role: "user", content: "hi" }] })
  await assert.rejects(
    () => sendChat({ cred, body, callerStream: false, model: "GLM-5.2", fetcher, fallback: false, queueBudgetMs: 0 }),
    (e) => {
      assert.equal(e.status, 503)
      assert.equal(e.diag.kind, "queue_gone")
      assert.equal(e.retryAfter, 1)
      assert.match(e.message, /排队已失效/)
      return true
    },
  )
  assert.equal(calls.post, 1, "排队失效不重发 POST")
  assert.equal(calls.get, 0, "预算耗尽时未轮询")
  assert.equal(calls.del, 1, "离开队列时调 DELETE")
})

test("队列解析：queueInfoOf 认 queued+trace-id+retry-after，缺项/非 queued 返回 undefined", () => {
  const full = queueInfoOf(new Headers({ "queue-status": "queued", "trace-id": "tr-1", "retry-after": "2" }))
  assert.deepEqual(full, { traceId: "tr-1", retryAfter: 2 })

  // queue-status 大小写不敏感
  assert.deepEqual(
    queueInfoOf(new Headers({ "queue-status": "QUEUED", "trace-id": "tr-2" })),
    { traceId: "tr-2", retryAfter: 5 },
    "默认 retry-after 5",
  )
  // 无 trace-id
  assert.equal(queueInfoOf(new Headers({ "queue-status": "queued", "retry-after": "2" })), undefined)
  // 非 queued
  assert.equal(queueInfoOf(new Headers({ "queue-status": "processing", "trace-id": "tr-3" })), undefined)
  assert.equal(queueInfoOf(new Headers({ "trace-id": "tr-3" })), undefined, "无 queue-status → undefined")
  assert.equal(queueInfoOf(new Headers()), undefined)
  // 非法/负 retry-after 回落默认 5
  assert.equal(queueInfoOf(new Headers({ "queue-status": "queued", "trace-id": "tr-4", "retry-after": "abc" })).retryAfter, 5)
  assert.equal(queueInfoOf(new Headers({ "queue-status": "queued", "trace-id": "tr-5", "retry-after": "-3" })).retryAfter, 5)
})

test("队列判定：fallbackRequested 只认 x-magpie-fallback: 1", () => {
  assert.equal(fallbackRequested(new Headers({ "x-magpie-fallback": "1" })), true)
  assert.equal(fallbackRequested(new Headers({ "x-magpie-fallback": " 1 " })), true, "允许空白")
  assert.equal(fallbackRequested(new Headers({ "x-magpie-fallback": "0" })), false)
  assert.equal(fallbackRequested(new Headers()), false)
})

// ═══ 会话忙：TM.00001041 退避重试 ═══════════════════════════════

test("会话忙（TM.00001041）→ 按 sessionRetryDelayMs 退避，前两次 400 后第三次 200", async () => {
  let calls = 0
  const fetcher = async () => {
    calls += 1
    if (calls <= 2) {
      return new Response('{"error_code":"TM.00001041","error_msg":"并发会话数已达上限(3个)"}', { status: 400 })
    }
    return okStream()
  }
  const { body } = reshapeChatBody({ model: "codearts/GLM-5.2", messages: [{ role: "user", content: "hi" }] })
  const t0 = Date.now()
  const res = await sendChat({ cred, body, callerStream: false, model: "GLM-5.2", fetcher })
  const elapsed = Date.now() - t0
  assert.equal(res.status, 200)
  const json = await res.json()
  assert.equal(json.choices[0].message.content, "收到")
  assert.equal(calls, 3, "两次占满 + 一次成功")
  // 退避区间：attempt0 ∈ [2000*0.8, 2000*1.2]，attempt1 ∈ [4000*0.8, 4000*1.2]
  assert.ok(elapsed >= 4_600, `退避总时长应覆盖两次最小退避（实测 ${elapsed}ms）`)
  assert.ok(elapsed < 9_000, `退避不应异常放大（实测 ${elapsed}ms）`)
})

test("sessionRetryDelayMs：落在 [0.8,1.2]×基准、非负、attempt 封顶", () => {
  const delays = [2_000, 4_000, 6_000, 8_000, 10_000]
  for (let attempt = 0; attempt <= 8; attempt++) {
    const base = delays[Math.min(attempt, delays.length - 1)]
    for (let i = 0; i < 5; i++) {
      const d = sessionRetryDelayMs(attempt, delays)
      assert.ok(Number.isInteger(d) && d >= 0, `attempt ${attempt} 退避非负整数（${d}）`)
      assert.ok(d >= base * 0.8 - 1 && d <= base * 1.2 + 1, `attempt ${attempt} 退避落在 ±20% 抖动区间（${d}，基准 ${base}）`)
    }
  }
})

test("风控码正则：SESSION_LIMIT_RE / GATEWAY_REFUSED_RE 覆盖代码与文案两形态", () => {
  assert.ok(SESSION_LIMIT_RE.test("TM.00001041"))
  assert.ok(SESSION_LIMIT_RE.test("并发会话数已达上限"))
  assert.equal(SESSION_LIMIT_RE.test("TM.00001042"), false, "不误伤邻近码")
  assert.ok(GATEWAY_REFUSED_RE.test("TM.00000001"))
  assert.ok(GATEWAY_REFUSED_RE.test("网络繁忙，请稍后重试"))
  assert.equal(GATEWAY_REFUSED_RE.test("TM.00000002"), false)
})

// ═══ 多模态错误：InferHub.001001020.406 → 400 ══════════════════

test("多模态错误：isNotMultimodalError 与 statusForVendorError 对 InferHub.001001020.406 返回 400", () => {
  const err = { code: "InferHub.001001020.406", message: "该模型不支持图片输入" }
  assert.equal(isNotMultimodalError(err), true)
  assert.equal(statusForVendorError(err), 400, "文本模型收到图片 → 400（模型级，不打死账号）")

  // 只有文案没有 code 也认
  assert.equal(isNotMultimodalError({ code: "", message: "not multimodal" }), true)
  assert.equal(statusForVendorError({ code: "", message: "not multimodal" }), 400)

  // 不误伤其他厂商错误
  assert.equal(isNotMultimodalError({ code: "InferHub.001001005.400", message: "stop 不支持" }), false)
  assert.equal(statusForVendorError({ code: "TM.000010051", message: "无权调用" }), 403)
  assert.equal(statusForVendorError({ code: "InferHub.APIG.0101.404", message: "not published" }), 502)
})

// ═══ 内部多模态模型表 ══════════════════════════════════════════

test("模型表：5 个内部多模态 id → modalities.input 含 image、capabilities.input.image=true", () => {
  assert.equal(MULTIMODAL_MODEL_IDS.size, 5, "内部多模态模型恰好 5 个")
  for (const id of MULTIMODAL_MODEL_IDS) {
    const entry = toModelEntry({ id, name: id, context: 1_048_576, output: 65_536 })
    assert.ok(entry.modalities.input.includes("image"), `${id}：modalities.input 含 image`)
    assert.equal(entry.capabilities.input.image, true, `${id}：capabilities.input.image=true`)
    assert.equal(entry.capabilities.output.image, false, `${id}：输出仍只有文本`)
  }
  // 带 codearts/ 前缀的展示 id 也按内部模型识别
  const prefixed = toModelEntry({ id: "codearts/kimi-k3", name: "Kimi K3", context: 1_000_000, output: 128_000 })
  assert.equal(prefixed.capabilities.input.image, true, "codearts/ 前缀剥掉后仍识别为多模态")
})

test("模型表：非多模态模型 image 为 false、modalities.input 只有 text", () => {
  const entry = toModelEntry({ id: "GLM-5.2", name: "GLM-5.2", context: 202_752, output: 65_536 })
  assert.deepEqual(entry.modalities.input, ["text"], "非多模态只有文本输入")
  assert.equal(entry.capabilities.input.image, false)
  assert.equal(entry.capabilities.input.text, true)
  assert.equal(entry.capabilities.input.audio, false)
  assert.equal(entry.capabilities.input.video, false)
  assert.equal(entry.capabilities.input.pdf, false)
})

test("模型表：deepseek-v4.1-flash-1017 是独立模型条目（与无日期 id 并存，不折叠）", () => {
  assert.equal(CATALOG.filter((m) => m.id === "deepseek-v4.1-flash-1017").length, 1, "CATALOG 里恰好一条")
  assert.ok(CATALOG.some((m) => m.id === "deepseek-v4.1-flash"), "无日期 id 也独立存在")
  assert.equal(isDatedModel("deepseek-v4.1-flash-1017"), true, "带日期判为独立模型")
  assert.equal(isDatedModel("deepseek-v4.1-flash"), false)

  const sm = staticModels()
  assert.ok(Object.hasOwn(sm, "deepseek-v4.1-flash-1017"), "静态目录含 1017 条目")
  assert.ok(Object.hasOwn(sm, "deepseek-v4.1-flash"), "静态目录含无日期条目")
  assert.equal(sm["deepseek-v4.1-flash-1017"].capabilities.input.image, true, "1017 条目是多模态")
  assert.notEqual(sm["deepseek-v4.1-flash-1017"], sm["deepseek-v4.1-flash"], "两条目彼此独立")
})
