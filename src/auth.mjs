// src/auth.mjs —— 凭据形状、STS 刷新、账号身份（自研实现）
import { createHash } from "node:crypto"
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { b64Json, firstOf, sleep } from "./util.mjs"
import { generateDpopKeyPair, keyPairFromStoredJwk, signDpopJws, sha256Hex } from "./crypto.mjs"
import { utf8 } from "./util.mjs"

/** STS token 端点与 OAuth 客户端常量（厂商协议）。 */
export const STS_TOKEN_ENDPOINT = "https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens"
export const CLIENT_ID = "codearts-agent"
export const REDIRECT_PATH = "/oauth/callback"

const TOKEN_TIMEOUT_MS = 30_000

const KEYS = ["access_key_id", "secret_access_key", "security_token", "expires_at", "refresh_token", "code_verifier", "dpop_private_key_jwk", "session_id"]

/**
 * magpie 账号记录 → 我们的凭据对象。`access` 是 sign-in 时写入的 JSON 串。
 */
export function credentialOf(auth) {
  if (!auth || auth.type !== "oauth") return null
  const raw = typeof auth.access === "string" ? auth.access : ""
  if (!raw) return null
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object") return null
  const cred = {}
  for (const k of KEYS) if (parsed[k] !== undefined) cred[k] = parsed[k]
  if (!cred.access_key_id || !cred.secret_access_key) return null
  return cred
}

/** STS token 响应 → 可持久化的凭据。 */
export function credentialFromTokenResponse(token, codeVerifier, keyPair, keepSessionId) {
  const c = token?.credentials ?? {}
  return {
    access_key_id: c.access_key_id ?? "",
    secret_access_key: c.secret_access_key ?? "",
    security_token: c.security_token ?? "",
    expires_at: c.expiration ?? "",
    refresh_token: token?.refresh_token,
    code_verifier: codeVerifier,
    dpop_private_key_jwk: keyPair.privateKeyJwk,
    // 续期必须沿用旧 session_id：它决定 x-ot-session-id，换掉就换会话槽，
    // 一分钟内几次续期就把账号的 3 个槽占满（TM.00001041）。
    // 0.3.10：这一行以前被上一行注释里的一串字面量 `` `r`n `` 吞掉，整句变成注释
    // 的一部分 —— 于是每次签发都不写 session_id，续期必换槽，且 sessionIdsOf/
    // officeace 的「按 session 归并」全部退化成按 access_key_id 归并。
    session_id: keepSessionId ?? randomSessionSeed(),
  }
}

function randomSessionSeed() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("")
}

/** POST STS token 端点（DPoP 证明），返回 `{credentials, refresh_token, ...}`。 */
export async function requestToken(body, keyPair, fetcher = fetch) {
  const dpop = await signDpopJws(keyPair, "POST", STS_TOKEN_ENDPOINT)
  const res = await fetcher(STS_TOKEN_ENDPOINT, {
    method: "POST",
    headers: { DPoP: dpop, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body).toString(),
    redirect: "error",
    signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
  })
  let data = null
  try {
    data = await res.json()
  } catch {
    data = null
  }
  if (!res.ok || !data?.credentials) {
    const message = `CodeArts token request failed: ${res.status}${data ? ` ${JSON.stringify(data)}` : ""}`
    if (data?.error === "invalid_grant" || isDeadRefreshToken(message)) {
      throw Object.assign(new Error(message), { signIn: "expired" })
    }
    throw new Error(message)
  }
  return data
}

export function isDeadRefreshToken(text) {
  return /ExpiredRefreshToken|STS5\.1806|invalid refresh token|refresh token has been used/i.test(String(text ?? ""))
}

/** 用存量 refresh_token 换新凭据（保留 verifier / DPoP 私钥 / 会话 id）。 */
export async function refreshCredential(cred, fetcher = fetch) {
  const refreshToken = firstOf(cred.refresh_token)
  if (!refreshToken || !cred.code_verifier || !cred.dpop_private_key_jwk) {
    throw Object.assign(new Error("CodeArts 凭据无法续期（缺 refresh_token / code_verifier / DPoP 私钥），请重新登录"), { signIn: "expired" })
  }
  const keyPair = keyPairFromStoredJwk(cred.dpop_private_key_jwk)
  const token = await requestToken(
    { client_id: CLIENT_ID, code_verifier: cred.code_verifier, grant_type: "refresh_token", refresh_token: refreshToken },
    keyPair,
    fetcher,
  )
const next = credentialFromTokenResponse(token, cred.code_verifier, keyPair, cred.session_id)
  if (!next.refresh_token) next.refresh_token = refreshToken
  if (cred.session_id) next.session_id = cred.session_id
  return next
}

/** 换一次完整登录：authorization_code → STS。 */
export async function exchangeAuthorizationCode(code, codeVerifier, port, keyPair, fetcher = fetch) {
  return requestToken(
    {
      client_id: CLIENT_ID,
      code,
      code_verifier: codeVerifier,
      grant_type: "authorization_code",
      redirect_uri: `http://127.0.0.1:${port}${REDIRECT_PATH}`,
    },
    keyPair,
    fetcher,
  )
}

/** refresh_token 是一个 JWT，`user_profile` claim 里有账号信息。 */
export function profileOf(cred) {
  const token = typeof cred?.refresh_token === "string" ? cred.refresh_token : ""
  const parts = token.split(".")
  if (parts.length !== 3) return null
  const payload = b64Json(parts[1])
  const raw = payload?.user_profile
  if (typeof raw === "string") return b64Json(raw) ?? (safeJson(raw) || null)
  return raw && typeof raw === "object" ? raw : null
}

function safeJson(text) {
  try {
    const v = JSON.parse(text)
    return v && typeof v === "object" ? v : null
  } catch {
    return null
  }
}

const IDENTIFIER_PATTERNS = [/::/, /^urn:/i, /^hw[0-9a-f]{6,}$/i, /^[0-9a-f]{8}-[0-9a-f]{4}-/i, /^[0-9a-f]{16,}$/i]

export function looksLikeIdentifier(value) {
  const s = String(value ?? "").trim()
  return !!s && IDENTIFIER_PATTERNS.some((re) => re.test(s))
}

/** 账号身份：id 用于区分账号；name 用于卡片显示（绝不把 IAM id 当名字）。 */
export function accountIdentityOf(cred) {
  const profile = profileOf(cred)
  const id = firstOf(profile?.principal_urn, profile?.account_name, profile?.account_id, profile?.user_id, cred?.user_name, cred?.user_id)
  const candidates = [cred?.user_phone, profile?.user_name, profile?.account_name, profile?.domain_name]
  let name = ""
  for (const c of candidates) {
    const v = firstOf(c)
    if (v && !looksLikeIdentifier(v)) {
      name = v
      break
    }
  }
  return { id, name }
}

/** 账号在上游的稳定会话头：同一账号所有进程、跨刷新都不变。 */
export async function sessionIdsOf(cred) {
  const seed = firstOf(cred?.session_id, accountIdentityOf(cred).id, cred?.access_key_id)
  const digest = await sha256Hex(utf8(`codearts-session:${seed}`))
  return { sessionId: digest.slice(0, 32), chatId: digest.slice(32, 64) }
}

/** 持久化新凭据（写回 magpie 账号）。 */
export async function persistCredential(client, body, providerId) {
  if (typeof client?.auth?.set !== "function") return false
  try {
    await client.auth.set({ path: { id: providerId }, body })
    return true
  } catch {
    return false
  }
}

// ═══ 跨进程单飞刷新 ═══════════════════════════════════════════════
// CodeArts 的 refresh_token 是**一次性**的：用一次后服务端回
// `STS5.1806 invalid refresh token: 'the refresh token has been used'`。
// 并发刷新（多请求同时 401、或宿主与插件各刷一次）会让后到的那次直接判死，
// 账号随即被标「已退出登录」—— 面板上看到的「用了几天突然退出」基本都是这个。
// magpie 每个请求都可能重建插件宿主，内存 Map 拦不住并发，所以单飞落在进程外：
// 文件锁 + 60 秒内同 refresh_token 的结果复用（谁先刷成，谁的结果大家共用）。

const REFRESH_CACHE_MS = 10 * 60_000
const REFRESH_LOCK_STALE_MS = 20_000
const REFRESH_WAIT_MS = 8_000
// 还没到续期窗口就不打 STS：refresh_token 是一次性的，提前刷=白烧一枚。
const REFRESH_SKIP_LEAD_MS = 5 * 60_000
// 进程内单飞：文件锁拦跨进程，Map 拦同进程并发（少一次锁竞争+一次上游往返）。
const inflight = new Map()

function cacheDirOf() {
  return process.env.MAGPIE_CACHE_DIR || join(homedir(), ".cache", "magpie")
}

function refreshKeyOf(token) {
  return createHash("sha256").update(String(token)).digest("hex").slice(0, 24)
}

function readRefreshCache(path) {
  try {
    const j = JSON.parse(readFileSync(path, "utf8"))
if (!j?.cred?.security_token) return null
    if (Date.now() - Number(j.at ?? 0) > REFRESH_CACHE_MS) return null
    return j.cred
  } catch {
    return null
  }
}

/** 跨刷新稳定的账号键：access_key_id 每次续期都会换（HSTA… 轮换），
 *  不能拿它做「最新凭据」指针的键，否则滞后实例永远找不到。session_id 跨刷新不变。 */
function stableKeyOf(cred) {
  return String(cred?.session_id || accountIdentityOf(cred).id || cred?.access_key_id || "")
}

function writeRefreshCache(path, cred) {
  try {
    mkdirSync(dirname(path), { recursive: true })
    const tmp = `${path}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify({ at: Date.now(), cred }), { mode: 0o600 })
    renameSync(tmp, path)
    // 另写一份「该账号当前最新凭据」指针（按稳定键）：
    // 拿着旧 refresh_token 的滞后实例即使过了结果缓存 TTL，也能靠它拿到新凭据，
    // 而不是去烧一枚已被用过的 token 然后被判死。
    const stable = stableKeyOf(cred)
    if (stable) {
      const cur = join(dirname(path), `codearts-current-${refreshKeyOf(stable)}.json`)
      const tmp2 = `${cur}.tmp-${process.pid}`
      writeFileSync(tmp2, JSON.stringify({ at: Date.now(), cred }), { mode: 0o600 })
      renameSync(tmp2, cur)
    }
  } catch {
    // 缓存写不进去只是少一次复用，不影响刷新本身
  }
}

/** 滞后实例救援：旧 token 被判死时，看看同账号是否已有别人刷出的新凭据。 */
function rescueCurrent(cred) {
  try {
    const stable = stableKeyOf(cred)
    if (!stable) return null
    const cur = join(cacheDirOf(), `codearts-current-${refreshKeyOf(stable)}.json`)
    const j = JSON.parse(readFileSync(cur, "utf8"))
    const c = j?.cred
    if (!c?.security_token || c.security_token === cred.security_token) return null
    const exp = Date.parse(String(c.expires_at ?? ""))
    if (Number.isFinite(exp) && exp <= Date.now()) return null
    return c
  } catch {
    return null
  }
}

function acquireLock(path, depth = 0) {
  try {
    mkdirSync(dirname(path), { recursive: true })
    const fd = openSync(path, "wx")
    try {
      writeSync(fd, String(process.pid))
    } finally {
      closeSync(fd)
    }
    return true
  } catch (e) {
    if (e?.code !== "EEXIST" || depth > 0) return false
    // 上次进程刷到一半崩了：超过 20 秒没动就抢过来
    try {
      if (Date.now() - statSync(path).mtimeMs > REFRESH_LOCK_STALE_MS) {
        unlinkSync(path)
        return acquireLock(path, depth + 1)
      }
    } catch {
      // 锁刚被释放，下一轮循环自己会抢到
    }
    return false
  }
}

function releaseLock(path) {
  try {
    unlinkSync(path)
  } catch {
    // 已经没了就算了
  }
}

/**
 * 刷新一次凭据，并发安全。返回 `{cred, reused, skipped?}`。
 * - `skipped: true`：凭据还没到续期窗口，原样返回，**不打 STS、不烧一次性 token**；
 * - `reused: true`：复用了别的实例/本进程在缓存窗口内的刷新结果（没再打上游）；
 * - 旧 token 被判死（STS5.1806）时先救援同账号最新凭据，救不到才抛 expired。
 * `force: true` 跳过「还没到期就不刷」的判断（被动 401 续期用）。
 */
export async function refreshOnce(cred, { fetcher = fetch, waitMs = REFRESH_WAIT_MS, force = false } = {}) {
  const token = firstOf(cred?.refresh_token)
  if (!token) {
    throw Object.assign(new Error("CodeArts 凭据缺 refresh_token，请重新登录"), { signIn: "expired" })
  }
  // 还没到续期窗口：原样返回，避免提前烧掉一次性 refresh_token
  const exp = Date.parse(String(cred?.expires_at ?? ""))
  if (!force && Number.isFinite(exp) && exp - Date.now() > REFRESH_SKIP_LEAD_MS) {
    return { cred, reused: true, skipped: true }
  }
  const dir = cacheDirOf()
  const key = refreshKeyOf(token)
  const cachePath = join(dir, `codearts-refresh-${key}.json`)
  const lockPath = join(dir, `codearts-refresh-${key}.lock`)

  const hit = readRefreshCache(cachePath)
  if (hit) return { cred: hit, reused: true }

  // 进程内单飞：同进程并发只打一次上游
  if (inflight.has(key)) return inflight.get(key)
  const task = (async () => {
    const deadline = Date.now() + waitMs
    for (;;) {
      if (acquireLock(lockPath)) break
      if (Date.now() > deadline) {
        // 别人正在刷：不抢着再烧一次一次性 token，交给宿主下一轮
        throw Object.assign(new Error("CodeArts 续期正在其他实例进行，稍后重试"), { signIn: "kept" })
      }
      await sleep(200)
      const shared = readRefreshCache(cachePath)
      if (shared) return { cred: shared, reused: true }
    }
    try {
      const again = readRefreshCache(cachePath)
      if (again) return { cred: again, reused: true }
      let next
      try {
        next = await refreshCredential(cred, fetcher)
      } catch (e) {
        // 旧 token 已被别人用过：救援同账号最新凭据，而不是把账号判死
        if (e?.signIn === "expired" || isDeadRefreshToken(e?.message)) {
          const rescued = rescueCurrent(cred)
          if (rescued) return { cred: rescued, reused: true }
        }
        throw e
      }
      writeRefreshCache(cachePath, next)
      return { cred: next, reused: false }
    } finally {
      releaseLock(lockPath)
    }
  })()
  inflight.set(key, task)
  try {
    return await task
  } finally {
    inflight.delete(key)
  }
}
