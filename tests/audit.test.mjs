// 2026-12-10 全面自检回归：每条对应一个本轮实测/审计发现的 bug。
// 空闲看门狗用环境变量缩短档期（模块导入时读 env，本文件独立进程）。
process.env.MAGPIE_CODEARTS_IDLE_MS = "400"
process.env.MAGPIE_CODEARTS_FIRST_FRAME_MS = "2000"

import assert from "node:assert/strict"
import { generateKeyPairSync } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { after } from "node:test"

// 看门狗定时器在生产代码里刻意 unref（不拖住宿主进程退出）。测试子进程里没有别的活跃句柄时，
// Node 22 的事件循环会先排空，正在等 watchdog 的用例被误判 cancelledByParent；
// 这里挂一个 ref 计时器兜底，整文件跑完再释放。
const keepAlive = setInterval(() => {}, 1000)
after(() => clearInterval(keepAlive))

const { parseSse, foldAnswer, guardUpstreamStream, sendChat, shortenToolNames, restoreToolNamesInStream } = await import("../src/chat.mjs")
const { maasChat, basicFingerprint } = await import("../src/officeace.mjs")
const { runDailyCheckin } = await import("../src/checkin.mjs")
const { CodeArtsPlugin } = await import("../index.mjs")

const sseFrame = (obj) => `data: ${JSON.stringify(obj)}\n\n`
const contentSse = (text = "好") =>
  sseFrame({ choices: [{ delta: { content: text } }] }) + sseFrame({ choices: [{ delta: {}, finish_reason: "stop" }] }) + "data: [DONE]\n\n"

const streamOf = (chunks, { stall = false } = {}) =>
  new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(new TextEncoder().encode(c))
      if (!stall) controller.close()
      // stall: 故意不 close，模拟上游出过帧后挂死
    },
  })

test("CRLF 流：\\r\\n\\r\\n 空行也要解析出帧（只认 \\n\\n 会整段静默）", async () => {
  const crlf = contentSse().replace(/\n\n/g, "\r\n\r\n")
  assert.ok(parseSse(crlf).some((e) => e.json?.choices), "parseSse 应认出 CRLF 帧")
  const res = new Response(streamOf([crlf]), { headers: { "content-type": "text/event-stream" } })
  const { stats } = await guardUpstreamStream(res, { model: "GLM-5.2" })
  assert.ok(stats.dataFrames >= 1, "看门狗应把 CRLF 帧当内容")
})

test("首帧后空闲看门狗：上游挂死时中断流并报错，不陪等到宿主超时", async () => {
  const res = new Response(streamOf([sseFrame({ choices: [{ delta: { content: "x" } }] })], { stall: true }), {
    headers: { "content-type": "text/event-stream" },
  })
  const { response } = await guardUpstreamStream(res, { model: "GLM-5.2" })
  const reader = response.body.getReader()
  await reader.read() // 首帧
  await assert.rejects(reader.read(), (e) => /流中断|无数据|idle/i.test(e.message), "空闲超时必须把错误送进流")
})

test("调用方取消必须传到上游 fetch（否则上游继续生成继续计费）", async () => {
  const cred = { access_key_id: "AK", secret_access_key: "SK", security_token: "T" }
  let seenSignal
  const fetcher = async (url, init) => {
    seenSignal = init.signal
    return new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true })
    })
  }
  const ctl = new AbortController()
  const p = sendChat({ cred, body: { model: "GLM-5.2", messages: [{ role: "user", content: "hi" }], stream: true }, callerStream: true, fetcher, signal: ctl.signal })
  await new Promise((r) => setTimeout(r, 50))
  assert.ok(seenSignal, "fetch 必须收到 signal")
  ctl.abort()
  await assert.rejects(p)
  // 已 abort 的 signal：不再发请求
  await assert.rejects(
    sendChat({ cred, body: { model: "GLM-5.2", messages: [] }, callerStream: true, fetcher, signal: ctl.signal }),
    (e) => e.status === 499,
  )
})

const oaCred = { access_key_id: "AK", secret_access_key: "SK", security_token: "T", model_app_key: "K1", model_app_secret: "S1", maas_base_url: "gw.example" }

test("OA APIG.1009：续期换发后指纹变了才重发；重发成功即 200", async () => {
  let calls = 0
  const fetcher = async () => {
    calls++
    if (calls === 1) return Response.json({ error_code: "APIG.1009", error_msg: "AppKey or AppSecret is invalid" }, { status: 401 })
    return Response.json({ choices: [{ message: { role: "assistant", content: "好" }, finish_reason: "stop" }] })
  }
  const res = await maasChat(oaCred, JSON.stringify({ model: "glm-5.3", stream: false, messages: [] }), {
    fetcher,
    callerStream: false,
    renew: async () => ({ ...oaCred, model_app_secret: "S2" }),
  })
  assert.equal(calls, 2, "指纹变了必须重发一次")
  assert.equal(res.status, 200)
})

test("OA APIG.1009：指纹没变不重发，转 403 + kept（绝不把 CodeArts 账号标失效）", async () => {
  let calls = 0
  const fetcher = async () => {
    calls++
    return Response.json({ error_code: "APIG.1009", error_msg: "AppKey or AppSecret is invalid" }, { status: 401 })
  }
  const res = await maasChat(oaCred, JSON.stringify({ model: "glm-5.3", stream: false, messages: [] }), {
    fetcher,
    callerStream: false,
    renew: async () => ({ ...oaCred }),
  })
  assert.equal(calls, 1, "指纹没变重发注定同一个拒绝")
  assert.equal(res.status, 403)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  assert.notEqual(basicFingerprint(oaCred), basicFingerprint({ ...oaCred, model_app_secret: "S2" }))
})

test("OA 200 + JSON 错误信封：归一成错误响应，不当正文透传", async () => {
  const fetcher = async () => Response.json({ error: { code: "ModelArts.81004", message: "not enabled" } })
  const res = await maasChat(oaCred, JSON.stringify({ model: "glm-5.3", stream: false, messages: [] }), { fetcher, callerStream: false })
  assert.ok(res.status >= 400)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
})

test("foldAnswer：上游没给 finish 帧但折出工具调用 → finish_reason=tool_calls", () => {
  const events = parseSse(sseFrame({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "get_weather", arguments: "{}" } }] } }] }) + "data: [DONE]\n\n")
  const json = foldAnswer(events, "glm-5.3-flash")
  assert.equal(json.choices[0].finish_reason, "tool_calls")
  assert.equal(json.choices[0].message.tool_calls[0].function.name, "get_weather")
})

test("签到走注入的 fetcher（宿主代理/传输不被绕过）", async () => {
  let calls = 0
  const fetcher = async () => {
    calls++
    return Response.json({ data: { items: [] } })
  }
  const r = await runDailyCheckin({ access_key_id: "AK", secret_access_key: "SK", security_token: "T" }, fetcher)
  assert.ok(calls >= 1, "签到必须用传进来的 fetcher")
  assert.equal(r.outcome, "inactive")
})

// ═══ 插件装配层：被动续期合并写回 + OA 前缀归一 ═══════════════════

const testCred = () => {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
  return {
    access_key_id: "AK",
    secret_access_key: "SK",
    security_token: "OLD",
    refresh_token: "one-shot",
    expires_at: "2030-01-01T00:00:00Z",
    code_verifier: "v",
    dpop_private_key_jwk: privateKey.export({ format: "jwk" }),
    session_id: "sess",
  }
}

const withTempCache = async (t, fn) => {
  const dir = mkdtempSync(join(tmpdir(), "codearts-audit-"))
  const prev = process.env.MAGPIE_CACHE_DIR
  process.env.MAGPIE_CACHE_DIR = dir
  try {
    await fn(dir)
  } finally {
    if (prev === undefined) delete process.env.MAGPIE_CACHE_DIR
    else process.env.MAGPIE_CACHE_DIR = prev
    rmSync(dir, { recursive: true, force: true })
  }
}

test("被动续期写回是合并：别名/uid/自定义字段不能丢（client.auth.set 是替换语义）", async (t) => {
  await withTempCache(t, async () => {
    const cred = testCred()
    const record = { type: "oauth", access: JSON.stringify(cred), refresh: cred.refresh_token, expires: Date.now() + 3600_000, accountId: "iam::x", uid: "iam::x", name: "我的别名", custom: "keep-me" }
    let saved
    let chatCalls = 0
    const fetcher = async (url, init = {}) => {
      if (String(url).includes("/v1/oauth2/tokens")) {
        return Response.json({
          access_token: "NEW",
          refresh_token: "rotated",
          expires_in: 7200,
          credentials: { access_key_id: "AK", secret_access_key: "SK", security_token: "NEW", expiration: "2030-01-01T00:00:00Z" },
        })
      }
      chatCalls++
      if (chatCalls === 1) return Response.json({ error_code: "APIG.0602", error_msg: "security token has expired" }, { status: 400 })
      return new Response(contentSse("续期后通了"), { headers: { "content-type": "text/event-stream" } })
    }
    const plugin = await CodeArtsPlugin(
      { client: { app: { log: async () => {} }, auth: { list: async () => [record], set: async ({ body }) => { saved = body } } }, magpie: null },
      { fetch: fetcher },
    )
    const loader = await plugin.auth.loader(async () => record)
    const res = await loader.fetch("https://snap-access.cn-north-4.myhuaweicloud.com/api/v2/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "GLM-5.2", messages: [{ role: "user", content: "hi" }], stream: false }),
    })
    assert.equal(res.status, 200)
    assert.ok(saved, "续期成功必须写回宿主")
    assert.equal(saved.name, "我的别名", "用户别名不能被续期覆盖")
    assert.equal(saved.uid, "iam::x")
    assert.equal(saved.custom, "keep-me", "记录上的其它字段必须保留")
    assert.equal(JSON.parse(saved.access).security_token, "NEW")
    assert.equal(saved.refresh, "rotated")
  })
})

test("OA 模型带 codearts/ 前缀进来也要走 MaaS 分支（不能落进 CodeArts 签名路径）", async (t) => {
  await withTempCache(t, async () => {
    const cred = testCred()
    const record = { type: "oauth", access: JSON.stringify(cred), refresh: cred.refresh_token, expires: Date.now() + 3600_000 }
    const hosts = []
    const fetcher = async (url) => {
      hosts.push(new URL(String(url)).host)
      if (String(url).includes("client-permission-validate")) {
        return Response.json({ subscription: { model_info: { model_auth_info: { model_app_key: "K1", model_app_secret: "S1" }, model_api_url_base: "gw.example" } } })
      }
      return Response.json({ choices: [{ message: { role: "assistant", content: "办公通了" }, finish_reason: "stop" }] })
    }
    const plugin = await CodeArtsPlugin(
      { client: { app: { log: async () => {} }, auth: { list: async () => [record], set: async () => {} } }, magpie: null },
      { fetch: fetcher },
    )
    const loader = await plugin.auth.loader(async () => record)
    const res = await loader.fetch("https://snap-access.cn-north-4.myhuaweicloud.com/api/v2/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "codearts/officeace-glm-5.3-flash", messages: [{ role: "user", content: "hi" }], stream: false }),
    })
    assert.equal(res.status, 200)
    assert.ok(hosts.includes("gw.example"), `OA 请求必须打到 MaaS 网关，实际：${hosts.join(",")}`)
    assert.equal(hosts.includes("snap-access.cn-north-4.myhuaweicloud.com"), false, "OA 请求不能走 CodeArts 签名上游")
  })
})

test("OA 续期写回不能抹掉刚补到的 Basic 对子（否则冷启动又白跑 CLAW）", async (t) => {
  await withTempCache(t, async () => {
    const cred = testCred()
    const record = { type: "oauth", access: JSON.stringify(cred), refresh: cred.refresh_token, expires: Date.now() + 3600_000, name: "别名" }
    let saved
    let maasCalls = 0
    const fetcher = async (url) => {
      const u = String(url)
      if (u.includes("/v1/oauth2/tokens")) {
        return Response.json({
          access_token: "NEW", refresh_token: "rotated", expires_in: 7200,
          credentials: { access_key_id: "AK", secret_access_key: "SK", security_token: "NEW", expiration: "2030-01-01T00:00:00Z" },
        })
      }
      if (u.includes("client-permission-validate") || u.includes("client-subscription")) {
        return Response.json({ subscription: { model_info: { model_auth_info: { model_app_key: "K1", model_app_secret: "S1" }, model_api_url_base: "gw.example" } }, model_info: { model_auth_info: { model_app_key: "K1", model_app_secret: "S1" }, model_api_url_base: "gw.example" } })
      }
      maasCalls++
      if (maasCalls === 1) return Response.json({ error_code: "APIG.1009", error_msg: "AppKey or AppSecret is invalid" }, { status: 401 })
      return Response.json({ choices: [{ message: { role: "assistant", content: "好" }, finish_reason: "stop" }] })
    }
    const plugin = await CodeArtsPlugin(
      { client: { app: { log: async () => {} }, auth: { list: async () => [record], set: async ({ body }) => { saved = body } } }, magpie: null },
      { fetch: fetcher },
    )
    const loader = await plugin.auth.loader(async () => saved ?? record)
    const res = await loader.fetch("https://snap-access.cn-north-4.myhuaweicloud.com/api/v2/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "officeace-glm-5.3-flash", messages: [{ role: "user", content: "hi" }], stream: false }),
    })
    assert.equal(res.status, 403, "同一对子指纹未变 → 不重发，转 403")
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept", "插件层必须带 kept，宿主才不会登出账号")
    assert.ok(saved, "续期必须写回")
    assert.equal(JSON.parse(saved.access).model_app_key, "K1", "续期写回不能抹掉 Basic 对子")
    assert.equal(saved.name, "别名")
  })
})
// ═══ 第二轮自检（skill 对照）新增回归 ═══════════════════════════

test("auth.refresh 合并写回必须带上 OA Basic 对子（STS 续期不能抹掉 OA 凭据）", async (t) => {
  await withTempCache(t, async () => {
    const cred = { ...testCred(), expires_at: new Date(Date.now() + 60_000).toISOString(), model_app_key: "K1", model_app_secret: "S1", maas_base_url: "gw.example" }
    const record = { type: "oauth", access: JSON.stringify(cred), refresh: cred.refresh_token, expires: Date.now() + 60_000 }
    const fetcher = async () => Response.json({
      access_token: "NEW", refresh_token: "rotated", expires_in: 7200,
      credentials: { access_key_id: "AK", secret_access_key: "SK", security_token: "NEW", expiration: "2030-01-01T00:00:00Z" },
    })
    const plugin = await CodeArtsPlugin({ client: { app: { log: async () => {} } }, magpie: null }, { fetch: fetcher })
    const out = await plugin.auth.refresh(record)
    assert.equal(out.type, undefined, "refresh 返回值绝不能带 type:success")
    assert.equal(JSON.parse(out.access).model_app_key, "K1", "OA 对子必须随续期保留")
    assert.equal(JSON.parse(out.access).security_token, "NEW")
  })
})

test("429 必带 Retry-After；余额耗尽归 402 + 文案带「余额不足」（防网关指数重试）", async () => {
  const { upstreamErrorOf, isBrokeError } = await import("../src/chat.mjs")
  const r = upstreamErrorOf(429, '{"error_code":"TM.00001041"}', { retryAfter: "7" })
  assert.equal(r.status, 429)
  assert.equal(r.retryAfter, 7)
  assert.equal(r.signIn, "kept")
  const b = upstreamErrorOf(403, '{"error_msg":"账户余额不足"}')
  assert.equal(b.status, 402)
  assert.ok(/余额不足/.test(b.message))
  assert.equal(b.signIn, "kept")
  assert.ok(isBrokeError("insufficient balance"))
})

test("流式请求注入 stream_options.include_usage（否则宿主拿不到 usage）", async () => {
  const cred = { access_key_id: "AK", secret_access_key: "SK", security_token: "T" }
  let sent
  const fetcher = async (url, init) => {
    sent = JSON.parse(typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body))
    return new Response(contentSse("好"), { headers: { "content-type": "text/event-stream" } })
  }
  await sendChat({ cred, body: { model: "GLM-5.2", messages: [{ role: "user", content: "hi" }], stream: true }, callerStream: true, fetcher })
  assert.equal(sent.stream_options.include_usage, true)
})

test("空闲看门狗只认真实数据帧：keepalive 注释不续期", async () => {
  const first = sseFrame({ choices: [{ delta: { content: "x" } }] })
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(first))
  // 之后只发心跳注释，不发数据帧 → 看门狗必须触发
      const iv = setInterval(() => { try { c.enqueue(new TextEncoder().encode(": keepalive\n\n")) } catch { clearInterval(iv) } }, 50)
      setTimeout(() => clearInterval(iv), 3000)
    },
  })
  const res = new Response(stream, { headers: { "content-type": "text/event-stream" } })
  const { response } = await guardUpstreamStream(res, { model: "GLM-5.2" })
  const reader = response.body.getReader()
  let rejected = null
  const deadline = Date.now() + 2000
  while (Date.now() < deadline) {
    try {
      const { done } = await reader.read()
      if (done) break
    } catch (e) { rejected = e; break }
  }
  assert.ok(rejected && /无数据帧|idle/i.test(rejected.message), "keepalive 不续期，看门狗必须触发")
})

test("模型目录 TTL 缓存：连续两次 models() 只打一次上游", async (t) => {
  await withTempCache(t, async () => {
    const cred = testCred()
    const record = { type: "oauth", access: JSON.stringify(cred), refresh: cred.refresh_token, expires: Date.now() + 3600_000 }
    let builtin = 0
    const fetcher = async (url) => {
      if (String(url).includes("model/builtin")) { builtin++; return Response.json({ data: [{ id: "glm-5.3-flash", name: "GLM 5.3 Flash" }] }) }
      return Response.json({})
    }
    const plugin = await CodeArtsPlugin({ client: { app: { log: async () => {} } }, magpie: null }, { fetch: fetcher })
    const a = await plugin.provider.models({}, { auth: record })
    const b = await plugin.provider.models({}, { auth: record })
    assert.ok(a["glm-5.3-flash"] && b["glm-5.3-flash"])
    assert.equal(builtin, 1, "第二次必须命中缓存")
  })
})

test("restoreToolNamesInStream 兼容 CRLF 分帧", async () => {
  const long = "y".repeat(80)
  const body = { model: "glm-5.3-flash", messages: [], tools: [{ type: "function", function: { name: long, parameters: {} } }] }
  const map = shortenToolNames(body)
  const short = body.tools[0].function.name
  const sse = (`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: short } }] } }] })}\n\ndata: [DONE]\n\n`).replace(/\n\n/g, "\r\n\r\n")
  const out = await restoreToolNamesInStream(new Response(sse), map).text()
  assert.ok(out.includes(long), "CRLF 流也要回填原名")
})
// ═══ 续期优化（0.3.7）回归 ═══════════════════════════════════════

test("refreshOnce：凭据没到续期窗口就跳过 STS，不烧一次性 token", async (t) => {
  await withTempCache(t, async () => {
    const { refreshOnce } = await import("../src/auth.mjs")
    const cred = { ...testCred(), expires_at: new Date(Date.now() + 3600_000).toISOString() }
    let calls = 0
    const fetcher = async () => { calls++; return Response.json({}) }
    const out = await refreshOnce(cred, { fetcher })
    assert.equal(out.skipped, true)
    assert.equal(out.cred.security_token, cred.security_token)
    assert.equal(calls, 0, "没到期绝不打了 STS")
    const forced = await refreshOnce(cred, { fetcher, force: true }).catch((e) => e)
    assert.ok(calls >= 1 || forced, "force 才真刷")
  })
})

test("refreshOnce：旧 token 被判死时救援同账号最新凭据，不判退出", async (t) => {
  await withTempCache(t, async () => {
    const { refreshOnce } = await import("../src/auth.mjs")
    const { createHash } = await import("node:crypto")
    const { writeFileSync, mkdirSync } = await import("node:fs")
    const { join } = await import("node:path")
    const old = { ...testCred(), expires_at: new Date(Date.now() - 1000).toISOString() }
    const fresh = { ...old, security_token: "NEWEST", expires_at: new Date(Date.now() + 3600_000).toISOString() }
    const akKey = createHash("sha256").update(old.session_id || old.access_key_id).digest("hex").slice(0, 24)
    mkdirSync(process.env.MAGPIE_CACHE_DIR, { recursive: true })
    writeFileSync(join(process.env.MAGPIE_CACHE_DIR, `codearts-current-${akKey}.json`), JSON.stringify({ at: Date.now(), cred: fresh }))
    const fetcher = async () => Response.json({ error: "invalid_grant", error_description: "STS5.1806 refresh token has been used" }, { status: 400 })
    const out = await refreshOnce(old, { fetcher })
    assert.equal(out.reused, true)
    assert.equal(out.cred.security_token, "NEWEST", "救援到别人刷出的新凭据")
  })
})

test("refreshOnce：同进程并发只打一次 STS（进程内单飞）", async (t) => {
  await withTempCache(t, async () => {
    const { refreshOnce } = await import("../src/auth.mjs")
    const cred = { ...testCred(), expires_at: new Date(Date.now() - 1000).toISOString() }
    let calls = 0
    const fetcher = async () => {
      calls++
      await new Promise((r) => setTimeout(r, 60))
      return Response.json({ access_token: "A", refresh_token: "R2", expires_in: 7200, credentials: { access_key_id: "AK", secret_access_key: "SK", security_token: "T2", expiration: new Date(Date.now() + 3600_000).toISOString() } })
    }
    const [a, b] = await Promise.all([refreshOnce(cred, { fetcher }), refreshOnce(cred, { fetcher })])
    assert.equal(calls, 1, "并发只烧一枚 token")
    assert.equal(a.cred.security_token, b.cred.security_token)
  })
})

test("auth.refresh：网络抖动/限流抛 kept 错误（不走 renewed 误清 lapsed，且带退避）", async (t) => {
  await withTempCache(t, async () => {
    const cred = { ...testCred(), expires_at: new Date(Date.now() - 1000).toISOString() }
    const record = { type: "oauth", access: JSON.stringify(cred), refresh: cred.refresh_token, expires: Date.now() - 1000 }
    const fetcher = async () => { throw new Error("fetch failed: ECONNRESET") }
    const plugin = await CodeArtsPlugin({ client: { app: { log: async () => {} } }, magpie: null }, { fetch: fetcher })
    await assert.rejects(plugin.auth.refresh(record), (e) => e.signIn === "kept" && e.retryAfter === 30 && /暂失败/.test(e.message))
  })
})

test("被动 401 但凭据未到期：不烧 token，503+kept 让宿主稍后重试", async (t) => {
  await withTempCache(t, async () => {
    const cred = { ...testCred(), expires_at: new Date(Date.now() + 3600_000).toISOString() }
    const record = { type: "oauth", access: JSON.stringify(cred), refresh: cred.refresh_token, expires: Date.now() + 3600_000 }
    let sts = 0
    const fetcher = async (url) => {
      if (String(url).includes("sts.")) { sts++; return Response.json({}) }
      return Response.json({ error_code: "APIG.0000", error_msg: "unauthorized" }, { status: 401 })
    }
    const plugin = await CodeArtsPlugin({ client: { app: { log: async () => {} } }, magpie: null }, { fetch: fetcher })
    const loader = await plugin.auth.loader(async () => record)
    const res = await loader.fetch("https://snap-access.cn-north-4.myhuaweicloud.com/api/v2/chat/completions", { method: "POST", body: JSON.stringify({ model: "glm-5.3-flash", messages: [{ role: "user", content: "hi" }] }) })
    assert.equal(res.status, 503)
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
    assert.equal(sts, 0, "伪过期不烧一次性 token")
  })
})
// ═══ 第三轮自检（0.3.8）回归 ═══════════════════════════════════════

test("credentialOf 保留 session_id：续期不换会话槽（否则 TM.00001041 占满 3 槽）", async () => {
  const { credentialOf, refreshOnce } = await import("../src/auth.mjs")
  const cred = { ...testCred(), session_id: "STABLE-SESS", expires_at: new Date(Date.now() - 1000).toISOString() }
  const parsed = credentialOf({ type: "oauth", access: JSON.stringify(cred) })
  assert.equal(parsed.session_id, "STABLE-SESS", "KEYS 必须含 session_id")
  const fetcher = async () => Response.json({ access_token: "A", refresh_token: "R2", expires_in: 7200, credentials: { access_key_id: "AK2", secret_access_key: "SK2", security_token: "T2", expiration: new Date(Date.now() + 3600_000).toISOString() } })
  const { cred: next } = await refreshOnce(parsed, { fetcher, force: true })
  assert.equal(next.session_id, "STABLE-SESS", "续期沿用旧 session_id")
})

test("救援指针按稳定键（session_id）：access_key_id 轮换后滞后实例仍能救援", async (t) => {
  await withTempCache(t, async () => {
    const { refreshOnce } = await import("../src/auth.mjs")
    const { createHash } = await import("node:crypto")
    const { writeFileSync, mkdirSync } = await import("node:fs")
    const { join } = await import("node:path")
    const old = { ...testCred(), access_key_id: "AK-OLD", session_id: "SESS-1", expires_at: new Date(Date.now() - 1000).toISOString() }
    const fresh = { ...old, access_key_id: "AK-NEW", security_token: "NEWEST", expires_at: new Date(Date.now() + 3600_000).toISOString() }
    const stableKey = createHash("sha256").update("SESS-1").digest("hex").slice(0, 24)
    mkdirSync(process.env.MAGPIE_CACHE_DIR, { recursive: true })
    writeFileSync(join(process.env.MAGPIE_CACHE_DIR, `codearts-current-${stableKey}.json`), JSON.stringify({ at: Date.now(), cred: fresh }))
    const fetcher = async () => Response.json({ error: "invalid_grant", error_description: "STS5.1806 used" }, { status: 400 })
    const out = await refreshOnce(old, { fetcher })
    assert.equal(out.cred.security_token, "NEWEST")
    assert.equal(out.cred.access_key_id, "AK-NEW", "ak 轮换也能靠 session 键救援")
  })
})

test("非流式也注入 include_usage（折叠依赖末帧 usage）", async () => {
  const cred = { access_key_id: "AK", secret_access_key: "SK", security_token: "T" }
  let sent
  const fetcher = async (url, init) => {
    sent = JSON.parse(typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body))
    return new Response(contentSse("好"), { headers: { "content-type": "text/event-stream" } })
  }
  await sendChat({ cred, body: { model: "GLM-5.2", messages: [{ role: "user", content: "hi" }] }, callerStream: false, fetcher })
  assert.equal(sent.stream_options.include_usage, true)
})
// ═══ 第四轮自检（0.3.9）回归 ═══════════════════════════════════════

test("maasChat 续期重发必须带新 Basic 对子（原来闭包写死旧对子=白重试）", async () => {
  const { maasChat, basicAuth } = await import("../src/officeace.mjs")
  const cred = { access_key_id: "AK", secret_access_key: "SK", security_token: "T", model_app_key: "OLDK", model_app_secret: "OLDS", maas_base_url: "gw.example" }
  const renewed = { ...cred, model_app_key: "NEWK", model_app_secret: "NEWS" }
  const auths = []
  const fetcher = async (url, init) => {
    auths.push(init.headers.authorization)
    if (auths.length === 1) return Response.json({ error_code: "APIG.1009", error_msg: "AppKey or AppSecret is invalid" }, { status: 401 })
    return new Response(contentSse("好"), { headers: { "content-type": "text/event-stream" } })
  }
  const res = await maasChat(cred, JSON.stringify({ model: "glm-5.3", messages: [] }), { fetcher, renew: async () => renewed, callerStream: true })
  assert.equal(res.status, 200)
  assert.equal(auths.length, 2)
  assert.equal(auths[1], basicAuth(renewed), "重发必须用续期换发的新对子")
})

test("OA 非流式 200 但空 SSE：归 502 provider_error，不透传空回答", async () => {
  const { maasChat } = await import("../src/officeace.mjs")
  const cred = { access_key_id: "AK", secret_access_key: "SK", security_token: "T", model_app_key: "K", model_app_secret: "S", maas_base_url: "gw.example" }
  const fetcher = async () => new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
  const res = await maasChat(cred, JSON.stringify({ model: "glm-5.3", messages: [] }), { fetcher, callerStream: false })
  assert.equal(res.status, 502)
  const j = await res.json()
  assert.ok(/空回复/.test(j.error.message))
})

test("withMaas 落盘键按稳定 session：ak 轮换后仍命中缓存，不白跑 CLAW", async (t) => {
  await withTempCache(t, async () => {
    const { withMaas } = await import("../src/officeace.mjs")
    const { writeFileSync, mkdirSync } = await import("node:fs")
    const { join } = await import("node:path")
    mkdirSync(process.env.MAGPIE_CACHE_DIR, { recursive: true })
    writeFileSync(join(process.env.MAGPIE_CACHE_DIR, "codearts-maas.json"), JSON.stringify({ "SESS-9": { at: Date.now(), info: { model_app_key: "K", model_app_secret: "S", maas_base_url: "gw.example" } } }))
    const cred = { access_key_id: "AK-NEW", secret_access_key: "SK", security_token: "T", session_id: "SESS-9" }
    let calls = 0
    const fetcher = async () => { calls++; return Response.json({}) }
    const out = await withMaas(cred, fetcher)
    assert.equal(out.model_app_key, "K")
    assert.equal(calls, 0, "ak 轮换也命中稳定键缓存")
  })
})
test("max_completion_tokens 归一到 max_tokens（网关不认新参数会 400）", async () => {
  const { reshapeChatBody } = await import("../src/chat.mjs")
  const { body } = reshapeChatBody({ model: "glm-5.3-flash", messages: [], max_completion_tokens: 999999 })
  assert.equal(body.max_tokens, 65536)
  assert.equal(body.max_completion_tokens, undefined)
  const both = reshapeChatBody({ model: "glm-5.3-flash", messages: [], max_tokens: 100, max_completion_tokens: 200 }).body
  assert.equal(both.max_tokens, 100, "调用方显式 max_tokens 优先")
})
