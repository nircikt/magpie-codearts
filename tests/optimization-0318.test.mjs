// 0.3.18 优化回归：审核帧/空首帧/稳定缓存/429 透传/续期代数/取消/分账号签到
process.env.MAGPIE_CODEARTS_IDLE_MS = "400"
process.env.MAGPIE_CODEARTS_FIRST_FRAME_MS = "2000"

import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { generateKeyPairSync } from "node:crypto"

const { guardUpstreamStream, sendChat, statusForVendorError, upstreamErrorOf } = await import("../src/chat.mjs")
const { stableCacheKey, refreshOnce } = await import("../src/auth.mjs")
const { runDailyCheckin } = await import("../src/checkin.mjs")
const { sleep } = await import("../src/util.mjs")
const { CodeArtsPlugin } = await import("../index.mjs")
const { SESSION_LIMIT_CODE } = await import("../src/internal.mjs")

const sseFrame = (obj) => `data: ${JSON.stringify(obj)}\n\n`
const streamOf = (chunks) =>
  new Response(
    new ReadableStream({
      start(c) {
        for (const x of chunks) c.enqueue(new TextEncoder().encode(x))
        c.close()
      },
    }),
    { headers: { "content-type": "text/event-stream", "content-encoding": "gzip", "content-length": "9999" } },
  )

const withTemp = async (t, fn) => {
  const dir = mkdtempSync(join(tmpdir(), "codearts-0318-"))
  const prevCache = process.env.MAGPIE_CACHE_DIR
  const prevConfig = process.env.MAGPIE_CONFIG_DIR
  process.env.MAGPIE_CACHE_DIR = dir
  process.env.MAGPIE_CONFIG_DIR = dir
  try {
    await fn(dir)
  } finally {
    if (prevCache === undefined) delete process.env.MAGPIE_CACHE_DIR
    else process.env.MAGPIE_CACHE_DIR = prevCache
    if (prevConfig === undefined) delete process.env.MAGPIE_CONFIG_DIR
    else process.env.MAGPIE_CONFIG_DIR = prevConfig
    rmSync(dir, { recursive: true, force: true })
  }
}

const testCred = (over = {}) => ({
  access_key_id: "AK-TEST",
  secret_access_key: "SK-TEST",
  security_token: "ST-TEST",
  refresh_token: "RT-TEST",
  session_id: "SESS-STABLE",
  expires_at: "2030-01-01T00:00:00Z",
  code_verifier: "v",
  dpop_private_key_jwk: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" }),
  ...over,
})

test("审核帧 81011.403 在流式路径也判 400（不再误报 502 触发换号）", async () => {
  const code = "InferHub.ModelArts.81011.403"
  assert.equal(statusForVendorError({ code, message: "内容审核不通过" }), 400)
  const res = streamOf([sseFrame({ text: "[DONE]", error_code: code, error_msg: "内容审核不通过" })])
  await assert.rejects(guardUpstreamStream(res, { model: "GLM-5.2" }), (e) => e.status === 400 && e.diag?.kind === "vendor_error")
})

test("只有 role/finish 的 200 流不再冒充成功；重建 Response 删压缩/定长头", async () => {
  const empty = streamOf([
    sseFrame({ choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: "tool_calls" }] }),
    "data: [DONE]\n\n",
  ])
  await assert.rejects(guardUpstreamStream(empty, { model: "GLM-5.2" }), (e) => e.status === 502 && /空回复/.test(e.message))

  const good = streamOf([sseFrame({ choices: [{ delta: { content: "好" } }] })])
  const { response, stats } = await guardUpstreamStream(good, { model: "GLM-5.2" })
  assert.equal(stats.contentBytes, 1)
  assert.equal(response.headers.get("content-encoding"), null)
  assert.equal(response.headers.get("content-length"), null)
})

test("fallback=true 遇会话限流立刻透传 429，不干等 30s", async () => {
  let calls = 0
  const fetcher = async () => {
    calls++
    return new Response(JSON.stringify({ error_code: SESSION_LIMIT_CODE, error_msg: "超过最大并发会话数" }), { status: 400 })
  }
  const t0 = Date.now()
  await assert.rejects(
    sendChat({ cred: testCred(), body: { model: "GLM-5.2", messages: [], stream: true }, callerStream: true, fallback: true, fetcher }),
    (e) => e.status === 429 && e.retryAfter > 0,
  )
  assert.equal(calls, 1)
  assert.ok(Date.now() - t0 < 1500, "不应进入 2/4/6/8/10s 退避")
  assert.equal(upstreamErrorOf(400, JSON.stringify({ error_code: SESSION_LIMIT_CODE })).status, 429)
})

test("可中断 sleep：宿主取消立即 499", async () => {
  const ctl = new AbortController()
  setTimeout(() => ctl.abort(), 20)
  const t0 = Date.now()
  await assert.rejects(sleep(600, ctl.signal), (e) => e.status === 499)
  assert.ok(Date.now() - t0 < 400)
})

test("缓存键跨 AK 轮换保持稳定，过期条目自动清理", async (t) => {
  await withTemp(t, async (dir) => {
    let calls = 0
    const fetcher = async (url) => {
      if (String(url).includes("/v1/model/builtin")) calls++
      return Response.json({ builtinModels: [{ modelId: "GLM-5.2", modelName: "GLM-5.2" }] })
    }
    const plugin = await CodeArtsPlugin({ client: { app: { log: async () => {} } }, magpie: null }, { fetch: fetcher })
    // 旧版留下的过期槽 + 轮换 AK 的新凭据
    const cacheFile = join(dir, "codearts-catalog.json")
    const { writeFileSync } = await import("node:fs")
    writeFileSync(cacheFile, JSON.stringify({ "AK-OLD": { until: Date.now() - 1000, models: {} } }))
    const creds = [testCred({ access_key_id: "AK-1" }), testCred({ access_key_id: "AK-2" })]
    for (const c of creds) {
      await plugin.provider.models("codearts", { auth: { type: "oauth", access: JSON.stringify(c) } })
    }
    const keys = Object.keys(JSON.parse(readFileSync(cacheFile, "utf8")))
    assert.deepEqual(keys, ["SESS-STABLE"], "缓存键应为稳定身份，而非轮换 AK")
    assert.equal(calls, 1, "AK 轮换后应命中同一份目录缓存")
  })
})

test("auth.refresh 抛 kept + retryAfter（不返回 renewed 对象）", async (t) => {
  await withTemp(t, async () => {
    const cred = testCred({ expires_at: new Date(Date.now() - 1000).toISOString() })
    const record = { type: "oauth", access: JSON.stringify(cred), refresh: cred.refresh_token, expires: Date.now() - 1000 }
    const fetcher = async () => { throw new Error("ECONNRESET") }
    const plugin = await CodeArtsPlugin({ client: { app: { log: async () => {} } }, magpie: null }, { fetch: fetcher })
    await assert.rejects(plugin.auth.refresh(record), (e) => e.signIn === "kept" && e.retryAfter === 30)
  })
})

test("救援账本按 rotation_seq 单调前进：同到期两代不倒退", async (t) => {
  await withTemp(t, async () => {
    const exp = "2030-01-01T00:00:00Z"
    let seq = 0
    const sts = async () => Response.json({
      access_token: `AT-${++seq}`,
      refresh_token: `RT-${seq}`,
      expires_in: 7200,
      credentials: { access_key_id: `AK-${seq}`, secret_access_key: "SK", security_token: `ST-${seq}`, expiration: exp },
    })
    const c1 = testCred({ security_token: "ST-0", refresh_token: "RT-0", expires_at: exp })
    const { cred: c2 } = await refreshOnce(c1, { fetcher: sts, force: true })
    assert.equal(c2.security_token, "ST-1")
    // 滞后实例拿旧 ST-0 来刷新，权威账本应直接救援 ST-1，不烧 STS
    let stsCalls = 0
    const countSts = async () => { stsCalls++; return sts() }
    const { cred: rescued, reused } = await refreshOnce(c1, { fetcher: countSts })
    assert.equal(rescued.security_token, "ST-1")
    assert.equal(stsCalls, 0)
    // 同 expiration 继续换发下一代：rotation_seq 保证写回成功
    const { cred: c3 } = await refreshOnce(c2, { fetcher: countSts, force: true })
    assert.equal(c3.security_token, "ST-2")
    assert.ok(c3.rotation_seq > c2.rotation_seq, "同到期也要靠代数递增识别新一代")
  })
})

test("签到账本按账号分槽：两账号不互相覆盖", async (t) => {
  await withTemp(t, async (dir) => {
    const confirmed = []
    const fetcher = async (url, init = {}) => {
      const raw = typeof init.body === "string" ? init.body : init.body ? new TextDecoder().decode(init.body) : ""
      const body = raw ? JSON.parse(raw) : {}
      if (String(url).includes("/v1/ops/delivery")) return Response.json({ data: { items: [{ campaignId: "C1", title: "签到", claimable: true, benefitAmount: 10 }] } })
      if (String(url).includes("/v1/ops/claim")) return Response.json({ benefit: { id: "B1" } })
      if (String(url).includes("/v1/ops/confirm")) {
        confirmed.push(body.campaignId)
        return Response.json({ ok: true })
      }
      return Response.json({})
    }
    const a = testCred({ session_id: "ACC-A" })
    const b = testCred({ session_id: "ACC-B" })
    const ra = await runDailyCheckin(a, fetcher)
    const rb = await runDailyCheckin(b, fetcher)
    assert.equal(ra.outcome, "claimed")
    assert.equal(rb.outcome, "claimed")
    assert.deepEqual(confirmed, ["C1", "C1"], "两个账号各自确认一次")
    const ledgers = readdirSync(dir).filter((f) => f.startsWith("codearts-checkins"))
    assert.equal(ledgers.length, 2, "账本应按账号分文件")
    for (const f of ledgers) assert.deepEqual(JSON.parse(readFileSync(join(dir, f), "utf8")).claimed, ["C1"])
  })
})

test("稳定键：本机登录 user_id 补为 domain_id；OAuth pending 按 ticket 隔离", async (t) => {
  const { desktopCredentialFromSession } = await import("../src/localsignin.mjs")
  const { writePendingOAuth, readPendingOAuth, clearPendingOAuth } = await import("../src/oauth.mjs")
  const local = desktopCredentialFromSession({ session: {
    domainId: "DOM-123",
    stationType: "HC",
    accessKey: "AK",
    secretKey: "SK",
    securityToken: "ST",
    expiresAt: "2030-01-01T00:00:00Z",
  } })
  assert.equal(local.cred.user_id, "DOM-123")
  assert.equal(stableCacheKey(local.cred), "DOM-123")

  await withTemp(t, async () => {
    const token = { credentials: { access_key_id: "AK" }, refresh_token: "RT" }
    const pair = { privateKeyJwk: {} }
    writePendingOAuth(token, pair, "v", 12345, "TICKET-A")
    assert.equal(readPendingOAuth(600_000, "TICKET-A")?.ticketId, "TICKET-A")
    assert.equal(readPendingOAuth(600_000, "TICKET-B"), null, "不应读别的登录的 pending")
    clearPendingOAuth("TICKET-B")
    assert.ok(readPendingOAuth(600_000, "TICKET-A"), "不该误删别的登录的 pending")
    clearPendingOAuth("TICKET-A")
    assert.equal(readPendingOAuth(600_000, "TICKET-A"), null)
  })
})
