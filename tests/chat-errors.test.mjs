import assert from "node:assert/strict"
import test, { after } from "node:test"

import { sendChat, reshapeChatBody, vendorErrorOf, guardUpstreamStream, isBrokeError, upstreamErrorOf } from "../src/chat.mjs"

// 首帧超时定时器刻意 unref（不拖住宿主进程退出）；测试子进程没有其他活跃句柄时事件循环会先排空，
// 把等待 watchdog 的用例误判成 cancelledByParent（Node 22）。挂一个 ref 计时器兜底，整文件跑完释放。
const keepAlive = setInterval(() => {}, 1000)
after(() => clearInterval(keepAlive))

const cred = { access_key_id: "AK", secret_access_key: "SK", security_token: "ST" }

function sseResponse(frames) {
  return new Response(frames.join("\n\n") + "\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })
}

/** 厂商错误帧（真实形状，2026-12-08 实测）。 */
function permissionErrorStream() {
  return sseResponse(['data:{"text":"[DONE]","error_code":"TM.000010051","error_msg":"您当前无权调用该模型，请联系企业管理员开通。"}'])
}

function notPublishedStream() {
  return sseResponse(['data:{"text":"[DONE]","error_code":"InferHub.APIG.0101.404","error_msg":"The API does not exist or has not been published in the environment"}'])
}

function busyResponse() {
  return new Response('{"error_code":"TM.00001041","error_msg":"并发会话数已达上限(3个)"}', { status: 400 })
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

test("会话占满（TM.00001041）自动退避重试，随后成功", async () => {
  let calls = 0
  const fetcher = async () => {
    calls += 1
    return calls <= 2 ? busyResponse() : okStream()
  }
  const { body } = reshapeChatBody({ model: "codearts/GLM-5.2", messages: [{ role: "user", content: "hi" }] })
  const res = await sendChat({ cred, body, callerStream: false, model: "GLM-5.2", fetcher, retryBaseMs: 5 })
  assert.equal(res.status, 200)
  const json = await res.json()
  assert.equal(json.choices[0].message.content, "收到")
  assert.equal(calls, 3, "两次占满 + 一次成功")
})

test("TM.00001041 映射为 429 会话限流，不误判额度用尽；真余额不足才归 402", () => {
  const raw = '{"error_code":"TM.00001041","error_msg":"并发会话数已达上限(3个)，请关闭部分会话后重试。"}'
  assert.equal(isBrokeError(raw), false)
  const err = upstreamErrorOf(400, raw)
  assert.equal(err.status, 429)
  assert.equal(err.signIn, "kept")
  assert.equal(err.retryAfter, 5)
  assert.equal(err.diag.kind, "session_limit")
  assert.match(err.message, /并发会话数已达上限/)
  const broke = upstreamErrorOf(400, '{"error_msg":"额度用尽"}')
  assert.equal(broke.status, 402)
  assert.equal(broke.diag.kind, "insufficient_balance")
})

test("非会话类错误不重试，直接抛出", async () => {
  let calls = 0
  const fetcher = async () => {
    calls += 1
    return new Response('{"error_msg":"boom"}', { status: 400 })
  }
  const { body } = reshapeChatBody({ model: "m", messages: [] })
  await assert.rejects(
    () => sendChat({ cred, body, callerStream: false, fetcher, retryBaseMs: 5 }),
    /HTTP 400/,
  )
  assert.equal(calls, 1, "只发一次")
})

test("401 标记 signIn expired", async () => {
  const fetcher = async () => new Response("{}", { status: 401 })
  const { body } = reshapeChatBody({ model: "m", messages: [] })
  await assert.rejects(
    () => sendChat({ cred, body, callerStream: false, fetcher, retryBaseMs: 5 }),
    (e) => e.status === 401 && e.signIn === "expired",
  )
})

test("benefit 免费模型：maas_type 参与签名并随请求发送", async () => {
  let captured = null
  const fetcher = async (_url, init) => {
    captured = init.headers
    return okStream()
  }
  const { body } = reshapeChatBody({ model: "codearts/glm-5.3-flash", messages: [{ role: "user", content: "hi" }] })
  const res = await sendChat({ cred, body, callerStream: false, benefit: true, fetcher, retryBaseMs: 5 })
  assert.equal(res.status, 200)
  assert.equal(captured.get("maas_type"), "benefit", "benefit 头必须发出")
  assert.match(captured.get("Authorization"), /SignedHeaders=.*maas_type.*,Signature=/, "maas_type 参与签名")
})

// ═══ 2026-12-08：厂商错误帧 / 空流（真 bug 回归）═══════════════

test("vendorErrorOf 认得出两种真实错误帧形状", () => {
  const a = vendorErrorOf({ text: "[DONE]", error_code: "TM.000010051", error_msg: "您当前无权调用该模型" })
  assert.equal(a.code, "TM.000010051")
  assert.match(a.message, /无权调用/)
  const b = vendorErrorOf({ error: { message: "boom", code: "X1" } })
  assert.equal(b.code, "X1")
  assert.equal(b.message, "boom")
  assert.equal(vendorErrorOf({ choices: [{ delta: { content: "hi" } }] }), null, "正常帧不是错误")
})

test("200 + 权限错误帧 → 403，带 vendorCode 诊断（不再当空回复）", async () => {
  const fetcher = async () => permissionErrorStream()
  const { body } = reshapeChatBody({ model: "codearts/GLM-5.1", messages: [{ role: "user", content: "hi" }] })
  await assert.rejects(
    () => sendChat({ cred, body, callerStream: true, model: "GLM-5.1", fetcher, retryBaseMs: 5 }),
    (e) => {
      assert.equal(e.status, 403)
      assert.equal(e.diag.vendorCode, "TM.000010051")
      assert.equal(e.diag.kind, "vendor_error")
      assert.match(e.message, /TM\.000010051/)
      return true
    },
  )
})

test("200 + 未发布错误帧 → 502 且透出 APIG.0101", async () => {
  const fetcher = async () => notPublishedStream()
  const { body } = reshapeChatBody({ model: "codearts/glm-5.3-flash", messages: [{ role: "user", content: "hi" }] })
  await assert.rejects(
    () => sendChat({ cred, body, callerStream: true, model: "glm-5.3-flash", fetcher, retryBaseMs: 5 }),
    (e) => e.status === 502 && /APIG\.0101/.test(e.message) && e.diag.vendorCode === "InferHub.APIG.0101.404",
  )
})

test("200 但只有 [DONE] → 502 empty_stream（看门狗兜底）", async () => {
  const fetcher = async () => sseResponse(["data: [DONE]"])
  const { body } = reshapeChatBody({ model: "codearts/GLM-5.2", messages: [{ role: "user", content: "hi" }] })
  await assert.rejects(
    () => sendChat({ cred, body, callerStream: false, model: "GLM-5.2", fetcher, retryBaseMs: 5 }),
    (e) => e.status === 502 && e.diag.kind === "empty_stream",
  )
})

test("首帧超时 → 502 并中断上游（不拖到宿主超时）", async () => {
  const stalled = new ReadableStream({ start() {} })
  const fetcher = async () => new Response(stalled, { status: 200, headers: { "content-type": "text/event-stream" } })
  const { body } = reshapeChatBody({ model: "codearts/GLM-5.2", messages: [{ role: "user", content: "hi" }] })
  const t0 = Date.now()
  await assert.rejects(
    () => sendChat({ cred, body, callerStream: false, model: "GLM-5.2", fetcher, retryBaseMs: 5, firstFrameMs: 120 }),
    (e) => e.status === 502 && e.diag.kind === "empty_stream",
  )
  assert.ok(Date.now() - t0 < 2000, "看门狗要远早于默认超时")
})

test("流式调用方：正常帧原样透传（含 [DONE]）", async () => {
  const fetcher = async () => okStream()
  const { body } = reshapeChatBody({ model: "codearts/GLM-5.2", messages: [{ role: "user", content: "hi" }] })
  const res = await sendChat({ cred, body, callerStream: true, model: "GLM-5.2", fetcher, retryBaseMs: 5 })
  assert.equal(res.status, 200)
  const text = await res.text()
  assert.match(text, /"content":"收"/)
  assert.match(text, /\[DONE\]/)
})

test("非流式：只有思考没有正文 → 502 empty_content（不再 200 空回复）", async () => {
  const reasoningOnly = sseResponse([
    'data: {"choices":[{"delta":{"reasoning_content":"想一想"}}]}',
    'data: {"choices":[{"delta":{},"finish_reason":"length"}]}',
    "data: [DONE]",
  ])
  const fetcher = async () => reasoningOnly
  const { body } = reshapeChatBody({ model: "codearts/GLM-5.2", messages: [{ role: "user", content: "hi" }] })
  await assert.rejects(
    () => sendChat({ cred, body, callerStream: false, model: "GLM-5.2", fetcher, retryBaseMs: 5 }),
    (e) => e.status === 502 && e.diag.kind === "empty_content" && e.diag.reasoningBytes > 0,
  )
})

test("guardUpstreamStream 直接可测：正常流返回可读 Response", async () => {
  const { response } = await guardUpstreamStream(okStream(), { model: "GLM-5.2", firstFrameMs: 1000 })
  assert.equal(response.status, 200)
  assert.match(await response.text(), /"content":"收"/)
})
