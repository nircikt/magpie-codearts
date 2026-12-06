import assert from "node:assert/strict"
import test from "node:test"

import { credentialOf, accountIdentityOf, looksLikeIdentifier, profileOf } from "../src/auth.mjs"
import { reshapeChatBody, parseSse, foldAnswer, upstreamModelId } from "../src/chat.mjs"
import { canonicalQuery, buildCanonicalRequest, sdkDateStamp } from "../src/sign.mjs"
import { parseVendorDate } from "../src/api.mjs"

test("credentialOf：oauth 的 access JSON", () => {
  const cred = { access_key_id: "ak", secret_access_key: "sk", security_token: "st" }
  const out = credentialOf({ type: "oauth", access: JSON.stringify(cred) })
  assert.equal(out.access_key_id, "ak")
  assert.equal(out.secret_access_key, "sk")
  assert.equal(credentialOf({ type: "oauth", access: "not-json" }), null)
  assert.equal(credentialOf(null), null)
})

test("upstreamModelId：去掉 codearts/ 前缀", () => {
  assert.equal(upstreamModelId("codearts/GLM-5.2"), "GLM-5.2")
  assert.equal(upstreamModelId("GLM-5.2"), "GLM-5.2")
})

test("reshapeChatBody：thinking 注入 / 关闭 / 显式 none", () => {
  const base = { model: "codearts/GLM-5.2", messages: [{ role: "user", content: "hi" }] }
  const a = reshapeChatBody(base, { thinking: true })
  assert.equal(a.body.model, "GLM-5.2")
  assert.deepEqual(a.body.thinking, { type: "enabled" })
  assert.equal(a.body.stream, true, "必须强制流式（非流式不扣积分）")

  const b = reshapeChatBody(base, { thinking: false })
  assert.deepEqual(b.body.thinking, { type: "disabled" }, "显式关思考（省 token）")

  const c = reshapeChatBody({ ...base, reasoning_effort: "none" }, { thinking: true })
  assert.deepEqual(c.body.thinking, { type: "disabled" })
  assert.equal(c.body.reasoning_effort, undefined)
})

test("reshapeChatBody：max_tokens 钳到 65536，非聊天体返回 null", () => {
  const out = reshapeChatBody({ model: "m", messages: [], max_tokens: 999_999 })
  assert.equal(out.body.max_tokens, 65_536)
  assert.equal(reshapeChatBody({ model: "m" }), null)
  assert.equal(reshapeChatBody({ messages: [] }), null)
})

test("reshapeChatBody：超长工具名截断到 64", () => {
  const long = "x".repeat(80)
  const out = reshapeChatBody({
    model: "m",
    messages: [],
    tools: [{ type: "function", function: { name: long } }],
  })
  const name = out.body.tools[0].function.name
  assert.equal(name.length, 64)
  assert.equal(out.names.get(name), long)
})

test("parseSse / foldAnswer：拼接增量与 usage", () => {
  const sse = [
    'data: {"choices":[{"delta":{"content":"你"}}]}',
    'data: {"choices":[{"delta":{"content":"好"}}]}',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2}}',
    "data: [DONE]",
    "",
  ].join("\n\n")
  const events = parseSse(sse)
  const out = foldAnswer(events, "m")
  assert.equal(out.choices[0].message.content, "你好")
  assert.equal(out.choices[0].finish_reason, "stop")
  assert.equal(out.usage.total_tokens, undefined)
  assert.equal(out.usage.prompt_tokens, 3)
})

test("canonicalQuery：按 key、再按 value 排序并转义", () => {
  const url = new URL("https://x/y?b=2&a=1&a=0&c=%E4%B8%AD")
  assert.equal(canonicalQuery(url), "a=0&a=1&b=2&c=%E4%B8%AD")
})

test("buildCanonicalRequest：行序与 SignedHeaders", () => {
  const headers = new Map([["host", "h"], ["x-sdk-date", "D"]])
  const req = buildCanonicalRequest("POST", "/p/", "", headers, "HASH")
  assert.equal(req.split("\n")[0], "POST")
  assert.equal(req.split("\n")[1], "/p/")
  assert.match(req, /host:h\nx-sdk-date:D/)
  assert.match(req, /\n\nhost;x-sdk-date\nHASH$/, "空行为 QUERY，随后是 SignedHeaders 与 payload hash")
})

test("sdkDateStamp：形如 20261207T031500Z", () => {
  const stamp = sdkDateStamp(Date.UTC(2026, 11, 7, 3, 15, 0))
  assert.equal(stamp, "20261207T031500Z")
})

test("accountIdentityOf：不把 IAM id 当名字", () => {
  assert.equal(looksLikeIdentifier("iam::01a2:user:hw1"), true)
  assert.equal(looksLikeIdentifier("hw084549492680862"), true)
  assert.equal(looksLikeIdentifier("张三"), false)
  const cred = { refresh_token: "", user_name: "hw084549492680862" }
  const id = accountIdentityOf(cred)
  assert.equal(id.name, "", "IAM id 不能作为显示名")
})

test("parseVendorDate：厂商时间串 → epoch", () => {
  assert.ok(parseVendorDate("2026-12-30 23:59:59") > 0)
  assert.equal(parseVendorDate(""), 0)
  assert.equal(parseVendorDate(undefined), 0)
})
