// tests/refresh-durability.test.mjs —— 一次性 refresh_token 丢失/竞态/重复判死回归
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readdirSync, unlinkSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { generateKeyPairSync } from "node:crypto"

async function withTempEnv(t, fn) {
  const root = mkdtempSync(join(tmpdir(), "codearts-durability-"))
  const cache = join(root, "cache")
  const config = join(root, "config")
  mkdirSync(cache, { recursive: true })
  mkdirSync(config, { recursive: true })
  const prevCache = process.env.MAGPIE_CACHE_DIR
  const prevConfig = process.env.MAGPIE_CONFIG_DIR
  process.env.MAGPIE_CACHE_DIR = cache
  process.env.MAGPIE_CONFIG_DIR = config
  t.after(() => {
    if (prevCache === undefined) delete process.env.MAGPIE_CACHE_DIR
    else process.env.MAGPIE_CACHE_DIR = prevCache
    if (prevConfig === undefined) delete process.env.MAGPIE_CONFIG_DIR
    else process.env.MAGPIE_CONFIG_DIR = prevConfig
    rmSync(root, { recursive: true, force: true })
  })
  return fn({ root, cache, config })
}

function makeCred(overrides = {}) {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
  return {
    access_key_id: "AK-OLD",
    secret_access_key: "SK-OLD",
    security_token: "OLD",
    refresh_token: "one-shot-R1",
    code_verifier: "verifier",
    dpop_private_key_jwk: privateKey.export({ format: "jwk" }),
    session_id: "STABLE-SESSION-1",
    expires_at: new Date(Date.now() - 60_000).toISOString(),
    ...overrides,
  }
}

const stsOk = (token = "rotated-R2", security = "NEW") => async () => Response.json({
  access_token: "A",
  refresh_token: token,
  expires_in: 7200,
  credentials: {
    access_key_id: "AK-NEW",
    secret_access_key: "SK-NEW",
    security_token: security,
    expiration: new Date(Date.now() + 7200_000).toISOString(),
  },
})

const stsUsed = () => async () => Response.json(
  { error_code: "STS5.1806", error_msg: "invalid refresh token: 'the refresh token has been used'" },
  { status: 400 },
)

test("刷新成功写耐用账本；缓存被清后旧 token 遇 STS5.1806 自动救援，不判退出", async (t) => {
  await withTempEnv(t, async ({ cache }) => {
    const { refreshOnce } = await import("../src/auth.mjs")
    const old = makeCred()
    const first = await refreshOnce(old, { fetcher: stsOk() })
    assert.equal(first.reused, false)

    // 模拟缓存目录被清（升级/磁盘清理），只保留配置目录里的耐用账本
    for (const name of readdirSync(cache)) {
      if (name.startsWith("codearts-")) unlinkSync(join(cache, name))
    }
    const rescued = await refreshOnce(old, { fetcher: stsUsed() })
    assert.equal(rescued.reused, true)
    assert.equal(rescued.cred.security_token, "NEW", "从耐用账本救回已轮换凭据")
    assert.equal(rescued.cred.refresh_token, "rotated-R2")
  })
})

test("开刷前读权威账号库：磁盘已是新 token 时绝不烧手上旧 token", async (t) => {
  await withTempEnv(t, async ({ config }) => {
    const { refreshOnce } = await import("../src/auth.mjs")
    const old = makeCred()
    const fresh = makeCred({ access_key_id: "AK-NEW", security_token: "NEW", refresh_token: "rotated-R2", expires_at: new Date(Date.now() + 3600_000).toISOString() })
    writeFileSync(join(config, "plugin-auth.json"), JSON.stringify({
      codearts: { type: "oauth", access: JSON.stringify(fresh), refresh: fresh.refresh_token, expires: Date.now() + 3600_000 },
    }))
    let calls = 0
    const out = await refreshOnce(old, { fetcher: async () => { calls++; return stsUsed()() } })
    assert.equal(calls, 0, "没有打 STS，避免烧掉已被轮换的旧 token")
    assert.equal(out.cred.refresh_token, "rotated-R2")
  })
})

test("STS5.1806 无救援时进入 kept 冷却，不立刻判死也不反复打 STS；超硬上限才 expired", async (t) => {
  await withTempEnv(t, async ({ config }) => {
    const { refreshOnce } = await import("../src/auth.mjs")
    const old = makeCred()
    let calls = 0
    const fetcher = async () => { calls++; return stsUsed()() }
    await assert.rejects(refreshOnce(old, { fetcher }), (e) => e.signIn === "kept" && /已失效|已被使用/.test(e.message))
    await assert.rejects(refreshOnce(old, { fetcher }), (e) => e.signIn === "kept")
    assert.equal(calls, 1, "冷却期内不再打 STS")

    const key = (await import("node:crypto")).createHash("sha256").update(old.refresh_token).digest("hex").slice(0, 24)
    const deadFile = join(config, `codearts-dead-${key}.json`)
    const dead = JSON.parse((await import("node:fs")).readFileSync(deadFile, "utf8"))
    dead.firstAt = Date.now() - 31 * 60_000
    writeFileSync(deadFile, JSON.stringify(dead))
    await assert.rejects(refreshOnce(old, { fetcher }), (e) => e.signIn === "expired")
  })
})

test("陈旧锁用原子 rename 抢占，两个抢者不会同时烧同一枚一次性 token", async (t) => {
  await withTempEnv(t, async ({ cache }) => {
    const { refreshOnce } = await import("../src/auth.mjs")
    const old = makeCred()
    const { createHash } = await import("node:crypto")
    const accountKey = createHash("sha256").update(old.session_id).digest("hex").slice(0, 24)
    const lock = join(cache, `codearts-account-${accountKey}.lock`)
    writeFileSync(lock, "999999")
    utimesSync(lock, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000))
    let calls = 0
    const out = await refreshOnce(old, { fetcher: async () => { calls++; return stsOk()() } })
    assert.equal(out.reused, false)
    assert.equal(calls, 1)
    assert.equal(out.cred.security_token, "NEW")
  })
})

test("活跃锁（40s，慢 STS 仍在进行）不得被当死锁抢走", async (t) => {
  await withTempEnv(t, async ({ cache }) => {
    const { refreshOnce } = await import("../src/auth.mjs")
    const { createHash } = await import("node:crypto")
    const old = makeCred()
    const accountKey = createHash("sha256").update(old.session_id).digest("hex").slice(0, 24)
    const lock = join(cache, `codearts-account-${accountKey}.lock`)
    writeFileSync(lock, "999999")
    utimesSync(lock, new Date(Date.now() - 40_000), new Date(Date.now() - 40_000))
    let calls = 0
    await assert.rejects(refreshOnce(old, { waitMs: 300, fetcher: async () => { calls++; return stsOk()() } }), (e) => e.signIn === "kept")
    assert.equal(calls, 0, "锁未过期时绝不打 STS")
  })
})

test("宿主 5 分钟提前续期窗口内，凭据到期前 4.5 分钟必须真刷（不被 skip 边界吞掉）", async (t) => {
  await withTempEnv(t, async () => {
    const { refreshOnce } = await import("../src/auth.mjs")
    const cred = makeCred({ expires_at: new Date(Date.now() + 4.5 * 60_000).toISOString() })
    let calls = 0
    const out = await refreshOnce(cred, { fetcher: async () => { calls++; return stsOk()() } })
    assert.equal(calls, 1, "进入宿主 lead 必须真刷新")
    assert.equal(out.cred.security_token, "NEW")
  })
})

test("auth.refresh 对死 token 抛 kept 错误（不返回 kept 对象，避免宿主误发 renewed 清 lapsed）", async (t) => {
  await withTempEnv(t, async () => {
    const { CodeArtsPlugin } = await import("../index.mjs")
    const old = makeCred()
    const record = { type: "oauth", access: JSON.stringify(old), refresh: old.refresh_token, expires: Date.now() - 1000 }
    const plugin = await CodeArtsPlugin({ client: { app: { log: async () => {} } }, magpie: null }, { fetch: stsUsed() })
    await assert.rejects(plugin.auth.refresh(record), (e) => e.signIn === "kept" && e.code === "CODEARTS_DEAD_TOKEN")
  })
})

test("救援/复用绝不倒写耐用账本；过期账本仍可救回，开刷前命中直接复用", async (t) => {
  await withTempEnv(t, async ({ config }) => {
    const { refreshOnce } = await import("../src/auth.mjs")
    const { createHash } = await import("node:crypto")
    const { readFileSync } = await import("node:fs")
    const old = makeCred()
    const durable = join(config, `codearts-credential-${createHash("sha256").update(old.session_id).digest("hex").slice(0, 24)}.json`)
    const fresh = makeCred({
      access_key_id: "AK-NEW",
      security_token: "NEW",
      refresh_token: "rotated-R2",
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
    })
    writeFileSync(durable, JSON.stringify({ at: Date.now(), cred: fresh }))
    let calls = 0
    // 1) 旧 token 已轮换、账本里有新代际：开刷前直接复用，零 STS 调用，账本不被旧值覆盖
    const first = await refreshOnce(old, { fetcher: async () => { calls++; return stsUsed()() } })
    assert.equal(calls, 0)
    assert.equal(first.cred.security_token, "NEW")
    // 手工写一个同代缓存，验证 2) 里确实清掉缓存并走救援
    const { readdirSync } = await import("node:fs")
    const cache = join(config, "..", "cache")
    writeFileSync(join(cache, "codearts-current-probe.json"), JSON.stringify({ at: Date.now(), cred: fresh }))

    // 2) 账本已过期：旧 token 遇 STS5.1806 仍能从账本救回，且不倒写账本
    //    清掉缓存里的同代凭据，强制走救援路径（与缓存目录被清的现场一致）
    for (const name of readdirSync(cache)) {
      if (name.startsWith("codearts-")) unlinkSync(join(cache, name))
    }
    const expired = new Date(Date.now() - 60_000).toISOString()
    writeFileSync(durable, JSON.stringify({ at: Date.now(), cred: { ...fresh, expires_at: expired } }))
    const rescued = await refreshOnce(old, { fetcher: stsUsed() })
    assert.equal(rescued.cred.refresh_token, "rotated-R2")
    assert.equal(JSON.parse(readFileSync(durable, "utf8")).cred.expires_at, expired)
  })
})

// ── 0.5.1 回归：旧备份冒充「新一代」把最新 refresh_token 顶掉 ──────────────
// 现场：0.3.17~0.5.0 的 validRescue 对两枚都没有 rotation_seq 的凭据无条件 return true，
// authoritativeCredential 又把 plugin-auth.json.bak* 里同 session 的旧凭据当成权威代返回，
// refreshOnce 于是 reused:true 吐回过期凭据、根本不打 STS；loader 把它写回账号库 →
// APIG.0602 → 401 登录已失效 → 宿主标 lapsed → usage 统计接口读不到额度。
test("旧备份里同 session 的旧凭据不得冒充救援（旧代不盖新代，照常打 STS）", async (t) => {
  await withTempEnv(t, async ({ config }) => {
    const { refreshOnce } = await import("../src/auth.mjs")
    const cur = makeCred({
      security_token: "CUR", refresh_token: "R-CUR",
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
    })
    const stale = makeCred({
      security_token: "STALE", refresh_token: "R-STALE",
      expires_at: new Date(Date.now() - 3600_000).toISOString(),
    })
    const rec = (c) => ({ type: "oauth", access: JSON.stringify(c), refresh: c.refresh_token, expires: Date.parse(c.expires_at) })
    writeFileSync(join(config, "plugin-auth.json"), JSON.stringify({ codearts: rec(cur) }))
    writeFileSync(join(config, "plugin-auth.json.bak"), JSON.stringify({ codearts: rec(stale) }))
    writeFileSync(join(config, "plugin-auth.json.bak-20261228-060620"), JSON.stringify({ codearts: rec({ ...stale, security_token: "OLDER", refresh_token: "R-OLDER" }) }))
    let calls = 0
    const out = await refreshOnce(cur, { force: true, fetcher: async () => { calls++; return stsOk("R-NEXT", "FRESH")() } })
    assert.equal(calls, 1, "旧备份不是权威代，必须真打 STS")
    assert.equal(out.reused, false)
    assert.equal(out.cred.security_token, "FRESH")
    assert.equal(out.cred.refresh_token, "R-NEXT")
  })
})

test("被旧凭据污染的账号记录：靠耐用账本救回最新代，并可再换发到可用凭据", async (t) => {
  await withTempEnv(t, async ({ config }) => {
    const { refreshOnce, renewUsable } = await import("../src/auth.mjs")
    const { createHash } = await import("node:crypto")
    const newest = makeCred({
      security_token: "NEWEST", refresh_token: "R-NEWEST",
      expires_at: new Date(Date.now() - 60_000).toISOString(),
    })
    const stale = makeCred({
      security_token: "STALE", refresh_token: "R-STALE",
      expires_at: new Date(Date.now() - 7200_000).toISOString(),
    })
    const key = createHash("sha256").update(newest.session_id).digest("hex").slice(0, 24)
    writeFileSync(join(config, `codearts-credential-${key}.json`), JSON.stringify({ at: Date.now(), cred: newest }))
    writeFileSync(join(config, "plugin-auth.json"), JSON.stringify({
      codearts: { type: "oauth", access: JSON.stringify(stale), refresh: stale.refresh_token, expires: Date.parse(stale.expires_at) },
    }))
    // 1) refreshOnce 先把旧记录救回账本里的最新代（不打 STS、不烧旧 token）
    const first = await refreshOnce(stale, { force: true, fetcher: stsUsed() })
    assert.equal(first.reused, true)
    assert.equal(first.cred.security_token, "NEWEST")
    // 2) 最新代 access 也已过期：renewUsable 必须拿它再去 STS 真换发一次
    let calls = 0
    const out = await renewUsable(stale, { force: true, fetcher: async () => { calls++; return stsOk("R-FRESH", "FRESH")() } })
    assert.equal(calls, 1, "救回的代际已过期时必须继续换发")
    assert.equal(out.cred.security_token, "FRESH")
    assert.equal(out.cred.refresh_token, "R-FRESH")
  })
})

test("auth.refresh：账号库被旧凭据污染时也能自愈为可用凭据（救回最新代后继续换发）", async (t) => {
  await withTempEnv(t, async ({ config }) => {
    const { CodeArtsPlugin } = await import("../index.mjs")
    const { createHash } = await import("node:crypto")
    const newest = makeCred({
      security_token: "NEWEST", refresh_token: "R-NEWEST",
      expires_at: new Date(Date.now() - 60_000).toISOString(),
    })
    const stale = makeCred({
      security_token: "STALE", refresh_token: "R-STALE",
      expires_at: new Date(Date.now() - 7200_000).toISOString(),
    })
    const key = createHash("sha256").update(newest.session_id).digest("hex").slice(0, 24)
    writeFileSync(join(config, `codearts-credential-${key}.json`), JSON.stringify({ at: Date.now(), cred: newest }))
    const record = { type: "oauth", access: JSON.stringify(stale), refresh: stale.refresh_token, expires: Date.parse(stale.expires_at) }
    writeFileSync(join(config, "plugin-auth.json"), JSON.stringify({ codearts: record }))
    let calls = 0
    const plugin = await CodeArtsPlugin({ client: { app: { log: async () => {} } }, magpie: null }, {
      fetch: async () => { calls++; return stsOk("R-FRESH", "FRESH")() },
    })
    const out = await plugin.auth.refresh(record)
    assert.equal(calls, 1)
    const next = JSON.parse(out.access)
    assert.equal(next.security_token, "FRESH")
    assert.equal(out.refresh, "R-FRESH")
    assert.equal(next.session_id, newest.session_id, "换发沿用同一 session_id")
  })
})
