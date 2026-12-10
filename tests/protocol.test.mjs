// 协议层自检：这些行为直接决定「跑不跑得通」，每条都对应一次实测事故。
import assert from "node:assert/strict"
import { generateKeyPairSync } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { MAX_SIGNED_BODY, isContentFilter, restoreToolNamesInStream, reshapeChatBody, sendChat, shortenToolNames, upstreamErrorOf } from "../src/chat.mjs"
import { toModelEntry } from "../src/models.mjs"
import { refreshOnce } from "../src/auth.mjs"

const chat = (extra = {}) => ({ model: "GLM-5.2", messages: [{ role: "user", content: "hi" }], ...extra })

test("stop 一律删除：大陆站任何非空 stop 都回 400 InferHub.001001005.400", () => {
  for (const stop of ["END", ["END"], ["", " "]]) {
    const r = reshapeChatBody(chat({ stop }))
    assert.equal("stop" in r.body, false, `stop=${JSON.stringify(stop)} 应被删除`)
  }
})

test("GLM + tools 注入 tool_stream（否则 60s 空闲断流）", () => {
  const tools = [{ type: "function", function: { name: "read", parameters: {} } }]
  assert.equal(reshapeChatBody(chat({ model: "glm-5.3-flash", tools })).body.tool_stream, true)
  // 非 GLM 不注入
  assert.equal("tool_stream" in reshapeChatBody(chat({ model: "deepseek-v4-pro-0813", tools })).body, false)
  // 只有 tools 没有 GLM 也不注入
  assert.equal("tool_stream" in reshapeChatBody(chat({ model: "glm-5.3-flash" })).body, false)
  // 调用方显式给了就尊重
  assert.equal(reshapeChatBody(chat({ model: "glm-5.3-flash", tools, tool_stream: false })).body.tool_stream, false)
})

test("超长工具名：55+hash8 截断，合法且可逆；覆盖 tool_choice 与历史", () => {
  const long = "mcp__very_long_server_name__".repeat(3) + "do_the_thing"
  assert.ok(long.length > 64)
  const body = chat({
    tools: [{ type: "function", function: { name: long, parameters: {} } }],
    tool_choice: { type: "function", function: { name: long } },
    messages: [{ role: "assistant", tool_calls: [{ id: "1", type: "function", function: { name: long, arguments: "{}" } }] }],
  })
  const short = shortenToolNames(body)
  const name = body.tools[0].function.name
  assert.equal(name.length, 64)
  assert.match(name, /_[0-9a-f]{8}$/)
  assert.equal(body.tool_choice.function.name, name, "tool_choice 必须同名替换")
  assert.equal(body.messages[0].tool_calls[0].function.name, name, "历史 tool_calls 必须同名替换")
  assert.equal(short.get(name), long)
})

test("流式回填：分片到达的截断名拼回原名", async () => {
  const long = "x".repeat(80)
  const body = chat({ tools: [{ type: "function", function: { name: long, parameters: {} } }] })
  const map = shortenToolNames(body)
  const short = body.tools[0].function.name
  const half = Math.floor(short.length / 2)
  const sse = [
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: short.slice(0, half) } }] } }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: short.slice(half) } }] } }] })}`,
    "data: [DONE]",
  ].join("\n\n") + "\n\n"
  const res = new Response(sse)
  const out = await restoreToolNamesInStream(res, map).text()
  assert.ok(out.includes(long.slice(0, half)), "第一片应是原名的对应片段")
  assert.ok(out.includes(long.slice(half)))
  assert.equal(out.includes(short), false, "短名不应出现在输出里")
})

test("错误分类：WAF 403 不是登录失效，内容审核先于 403 判", () => {
  const waf = upstreamErrorOf(403, '{"error_code":"TM.00000001","error_msg":"网络繁忙"}')
  assert.equal(waf.status, 503)
  assert.equal(waf.signIn, "kept")

  const audit = upstreamErrorOf(403, '{"error_code":"InferHub.ModelArts.81011"}')
  assert.equal(audit.status, 400)
  assert.equal(audit.signIn, "kept")
  assert.ok(isContentFilter(audit.message))

  assert.equal(upstreamErrorOf(401, "").signIn, "expired")
  // STS 临时凭据过期是 400，不是 401
  assert.equal(upstreamErrorOf(400, '{"error_code":"APIG.0602"}').signIn, "expired")
})

test("请求体 >12MB 本地就 413，不等 APIG 的 30 秒伪签名错", async () => {
  const cred = { access_key_id: "AK", secret_access_key: "SK", security_token: "T" }
  await assert.rejects(
    sendChat({
      cred,
      body: { model: "GLM-5.2", messages: [{ role: "user", content: "y".repeat(MAX_SIGNED_BODY + 1024) }], stream: true },
      callerStream: true,
    }),
    (e) => e.status === 413,
  )
})

test("模型条目：free 与两个 toolcall 拼写都要写（写错位置会静默为假）", () => {
  const entry = toModelEntry({ id: "glm-5.3-flash", name: "GLM 5.3 Flash", context: 1048576, free: true })
  assert.equal(entry.free, true, "免费模型必须标 free，否则按付费计权")
  assert.equal(entry.tool_call, true, "静态目录用 tool_call")
  assert.equal(entry.toolcall, true, "动态目录用 toolcall")
  assert.equal(toModelEntry({ id: "GLM-5.2", name: "GLM 5.2" }).free, false)
})

test("refreshOnce：60 秒内同 token 复用别人的刷新结果，不再烧一次性 token", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "codearts-refresh-"))
  const prev = process.env.MAGPIE_CACHE_DIR
  process.env.MAGPIE_CACHE_DIR = dir
  t.after(() => {
    if (prev === undefined) delete process.env.MAGPIE_CACHE_DIR
    else process.env.MAGPIE_CACHE_DIR = prev
    rmSync(dir, { recursive: true, force: true })
  })

  let upstream = 0
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
  const cred = {
    access_key_id: "AK",
    secret_access_key: "SK",
    security_token: "OLD",
    refresh_token: "one-shot-token",
    code_verifier: "v",
    dpop_private_key_jwk: privateKey.export({ format: "jwk" }),
  }
  const fetcher = async () => {
    upstream++
    return Response.json({
      access_token: "NEW",
      refresh_token: "rotated",
      expires_in: 7200,
      credentials: { access_key_id: "AK", secret_access_key: "SK", security_token: "NEW", expiration: "2030-01-01T00:00:00Z" },
    })
  }
  const a = await refreshOnce(cred, { fetcher })
  assert.equal(a.reused, false)
  const b = await refreshOnce(cred, { fetcher })
  assert.equal(b.reused, true, "第二次必须复用，不能再去烧一次")
  assert.equal(upstream, 1, "上游只应被调用一次")
  assert.equal(b.cred.security_token, "NEW")
})

test("refreshOnce：没有 refresh_token 立即 expired，不反复重试", async () => {
  await assert.rejects(refreshOnce({ access_key_id: "AK" }), (e) => e.signIn === "expired")
})
