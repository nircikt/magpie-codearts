import assert from "node:assert/strict"
import test from "node:test"

import { sendChat, reshapeChatBody } from "../src/chat.mjs"

const cred = { access_key_id: "AK", secret_access_key: "SK", security_token: "ST" }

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
