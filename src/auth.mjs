// src/auth.mjs —— 凭据形状、STS 刷新、账号身份（自研实现）
import { createHash } from "node:crypto"
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { b64Json, firstOf, sleep } from "./util.mjs"
import { keyPairFromStoredJwk, signDpopJws, sha256Hex } from "./crypto.mjs"
import { utf8 } from "./util.mjs"

/** STS token 端点与 OAuth 客户端常量（厂商协议）。 */
export const STS_TOKEN_ENDPOINT = "https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens"
export const CLIENT_ID = "codearts-agent"
export const REDIRECT_PATH = "/oauth/callback"

const TOKEN_TIMEOUT_MS = 30_000

const KEYS = ["access_key_id", "secret_access_key", "security_token", "expires_at", "refresh_token", "code_verifier", "dpop_private_key_jwk", "session_id", "rotation_seq"]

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
// 必须大于 TOKEN_TIMEOUT_MS（30s）：慢请求期间别的实例不能把活跃锁当死锁抢走。
const REFRESH_LOCK_STALE_MS = 90_000
const REFRESH_WAIT_MS = 8_000
// 距离到期还大于 5 分钟就不打 STS：refresh_token 是一次性的，提前刷=白烧一枚。
// 与宿主 REFRESH_LEAD_MS（5min）对齐：进入宿主提前续期窗口才真刷，
// 切勿调小（调小会让宿主 5min 提前续期时跳过 STS、把旧凭据原样交还宿主）。
const REFRESH_SKIP_LEAD_MS = 5 * 60_000
// STS5.1806（refresh token has been used）发生在「别人已经刷走一枚新 token、
// 但本地记录/缓存没落下」时。先给一段救援冷却，别把账号立刻判死；
// 超过硬上限仍救不回来才判 expired 让宿主提示重新登录。
const DEAD_TOKEN_COOLDOWN_MS = 15 * 60_000
const DEAD_TOKEN_EXPIRE_AFTER_MS = 30 * 60_000
// 进程内单飞：文件锁拦跨进程，Map 拦同进程并发（少一次锁竞争+一次上游往返）。
const inflight = new Map()

function cacheDirOf() {
  return process.env.MAGPIE_CACHE_DIR || join(homedir(), ".cache", "magpie")
}

/**
 * 持久化凭据/死 token 标记的目录：生产环境是 magpie 配置目录（~/.config/magpie），
 * 不会被清缓存工具扫掉；测试里设置 MAGPIE_CACHE_DIR 时跟随临时目录隔离。
 */
function durableDirOf() {
  return process.env.MAGPIE_CONFIG_DIR || process.env.MAGPIE_CACHE_DIR || join(homedir(), ".config", "magpie")
}

function readJsonSafe(path) {
  try {
    const j = JSON.parse(readFileSync(path, "utf8"))
    return j && typeof j === "object" ? j : null
  } catch {
    return null
  }
}

function writeJsonAtomic(path, value) {
  try {
    mkdirSync(dirname(path), { recursive: true })
    const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
    writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 })
    renameSync(tmp, path)
    return true
  } catch {
    return false
  }
}

function refreshKeyOf(token) {
  return createHash("sha256").update(String(token)).digest("hex").slice(0, 24)
}

function readRefreshCache(path, inputCred = null) {
  try {
    const j = JSON.parse(readFileSync(path, "utf8"))
    const c = j?.cred
    if (!c?.security_token) return null
    if (Date.now() - Number(j.at ?? 0) > REFRESH_CACHE_MS) return null
    const exp = Date.parse(String(c.expires_at ?? ""))
    if (Number.isFinite(exp) && exp <= Date.now()) return null
    if (inputCred && c.security_token === inputCred.security_token && c.refresh_token === inputCred.refresh_token) return null
    return c
  } catch {
    return null
  }
}

/** 跨刷新稳定的账号键：access_key_id 每次续期都会换（HSTA… 轮换），
 *  不能拿它做「最新凭据」指针的键，否则滞后实例永远找不到。session_id 跨刷新不变。 */
export function stableCacheKey(cred) {
  return String(cred?.session_id || accountIdentityOf(cred).id || cred?.access_key_id || "")
}

function stableKeyOf(cred) {
  return stableCacheKey(cred)
}

function rotationSeqOf(c) {
  const n = Number(c?.rotation_seq ?? c?.rotationSeq)
  return Number.isSafeInteger(n) && n > 0 ? n : 0
}

function writeNewerPointer(path, cred, inputCred, seq = rotationSeqOf(cred)) {
  const prev = readJsonSafe(path)?.cred
  if (!newerRescueCandidate(cred, prev, inputCred, seq)) return
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  writeFileSync(tmp, JSON.stringify({ at: Date.now(), cred }), { mode: 0o600 })
  renameSync(tmp, path)
}

/** 只有成功换出下一代时写刷新缓存与耐用账本；救援/复用绝不写回。 */
function writeRefreshCache(path, cred, inputCred) {
  try {
    mkdirSync(dirname(path), { recursive: true })
    const stable = stableKeyOf(cred)
    const durablePath = stable ? join(durableDirOf(), `codearts-credential-${refreshKeyOf(stable)}.json`) : ""
    const seq = Math.max(
      rotationSeqOf(readJsonSafe(path)?.cred),
      rotationSeqOf(durablePath ? readJsonSafe(durablePath)?.cred : null),
      rotationSeqOf(inputCred),
    ) + 1
    const next = { ...cred, rotation_seq: seq }
    const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
    writeFileSync(tmp, JSON.stringify({ at: Date.now(), cred: next }), { mode: 0o600 })
    renameSync(tmp, path)
    if (stable) {
      const cur = join(dirname(path), `codearts-current-${refreshKeyOf(stable)}.json`)
      writeNewerPointer(cur, next, inputCred, seq)
    }
  } catch {
    // 缓存写不进去只是少一次复用，不影响刷新本身
  }
  // 真正耐用的救援账本落在配置目录：cache 被清/换机/宿主升级时仍能救回轮换出的 token。
  const stable = stableKeyOf(cred)
  if (stable) {
    const durable = join(durableDirOf(), `codearts-credential-${refreshKeyOf(stable)}.json`)
    const prev = readJsonSafe(durable)?.cred
    const seq = Math.max(rotationSeqOf(prev), rotationSeqOf(inputCred)) + 1
    const next = { ...cred, rotation_seq: seq }
    if (newerRescueCandidate(next, prev, inputCred, seq)) {
      if (!writeJsonAtomic(durable, { at: Date.now(), cred: next })) {
        throw new Error(`CodeArts 耐用救援账本写入失败: ${durable}`)
      }
    }
    cred.rotation_seq = seq
  }
}

/** magpie 账号记录（含 .bak 备份）→ 我们的凭据对象，兼容 oauth.access 与 api.key。 */
function credentialFromAuthRecord(record) {
  const access = typeof record?.access === "string" ? record.access.trim() : ""
  if (access) {
    const direct = credentialOf({ type: "oauth", access })
    if (direct) return direct
  }
  const key = typeof record?.key === "string" ? record.key.trim() : ""
  if (!key) return null
  try {
    const parsed = JSON.parse(key)
    if (parsed && typeof parsed === "object") {
      if (typeof parsed.access === "string") return credentialOf({ type: "oauth", access: parsed.access })
      return credentialOf({ type: "oauth", access: JSON.stringify(parsed) })
    }
  } catch {
    // 不是 JSON 凭据
  }
  return null
}

function authStateFiles() {
  const dir = durableDirOf()
  const files = [join(dir, "plugin-auth.json")]
  try {
    for (const name of readdirSync(dir)) {
      if (/^plugin-auth\.json\.bak/i.test(name)) files.push(join(dir, name))
    }
  } catch {
    // 目录不存在
  }
  return files
}

function expiryOf(c) {
  const exp = Date.parse(String(c?.expires_at ?? ""))
  return Number.isFinite(exp) ? exp : -Infinity
}

/** 只有真正成功换出下一代、且 expiry 单调更新时才写救援账本。 */
function newerRescueCandidate(c, prev, inputCred, seq = rotationSeqOf(c)) {
  if (!c?.security_token || !newerRescue(c, inputCred)) return false
  if (!prev) return true
  if (prev.security_token === c.security_token) return false
  const cSeq = seq || rotationSeqOf(c)
  const prevSeq = rotationSeqOf(prev)
  if (cSeq > prevSeq) return true
  if (prevSeq > cSeq) return false
  const cExp = expiryOf(c)
  const prevExp = expiryOf(prev)
  return cExp > prevExp
}

/** 救援候选须同账号且安全令牌已变化；允许已过期的 access（refresh_token 仍可用）。 */
function newerRescue(c, cred) {
  return c?.security_token &&
    c.security_token !== cred.security_token &&
    (c.session_id || accountIdentityOf(c).id || c.access_key_id) === stableKeyOf(cred)
}

/** 候选是否真比当前凭据更新：同到期时靠 rotation_seq 区分两代，杜绝旧 token 回流。 */
function newerGeneration(candidate, current) {
  const cSeq = rotationSeqOf(candidate)
  const curSeq = rotationSeqOf(current)
  if (cSeq && curSeq) return cSeq > curSeq
  if (cSeq) return expiryOf(candidate) >= expiryOf(current)
  if (curSeq) return false
  return expiryOf(candidate) > expiryOf(current)
}

function validRescue(c, cred) {
  if (!newerRescue(c, cred)) return false
  // 过期账本仍可救回（refresh_token 一次性，access 过期不等于令牌失效）；
  // 但候选必须**严格更新**：旧备份（plugin-auth.json.bak*）里同 session 的旧凭据带更早的
  // expires_at（且旧记录没有 rotation_seq），绝不能当成「新一代」救回来——
  // 0.5.0 之前这里对两枚无 seq 的凭据无条件 return true，旧备份反复盖掉最新代，
  // 表现为续期永远吐回过期凭据 → APIG.0602 → 401 登录已失效 → 额度「统计接口无响应」。
  const cSeq = rotationSeqOf(c)
  const curSeq = rotationSeqOf(cred)
  if (cSeq && curSeq) return cSeq > curSeq
  if (curSeq && !cSeq) return false
  if (cSeq && !curSeq) return expiryOf(c) >= expiryOf(cred)
  return expiryOf(c) > expiryOf(cred)
}

function newerOf(a, b) {
  if (!a) return b
  if (!b) return a
  return newerGeneration(b, a) ? b : a
}

/** 滞后实例救援：旧 token 被判死时，从耐用账本 / 缓存 / 账号库（含备份）找同账号最新凭据。 */
function rescueCurrent(cred) {
  const stable = stableKeyOf(cred)
  if (!stable) return null
  const key = refreshKeyOf(stable)
  let best = null
  const consider = (c) => {
    if (c && stableKeyOf(c) === stable && validRescue(c, cred)) best = newerOf(best, c)
  }
  consider(readJsonSafe(join(durableDirOf(), `codearts-credential-${key}.json`))?.cred)
  consider(readJsonSafe(join(cacheDirOf(), `codearts-current-${key}.json`))?.cred)
  for (const file of authStateFiles()) {
    const j = readJsonSafe(file)
    if (!j || typeof j !== "object") continue
    for (const [slot, record] of Object.entries(j)) {
      if (slot !== "codearts" && !slot.startsWith("codearts#")) continue
      consider(credentialFromAuthRecord(record))
    }
  }
  return best
}

/** 开刷前读权威账号库：若磁盘上已是另一枚（更新的）refresh_token，绝不烧手上这枚旧 token。 */
function authoritativeCredential(cred) {
  const stable = stableKeyOf(cred)
  if (!stable) return null
  const key = refreshKeyOf(stable)
  const durable = readJsonSafe(join(durableDirOf(), `codearts-credential-${key}.json`))?.cred
  if (durable && stableKeyOf(durable) === stable && validRescue(durable, cred)) {
    return durable
  }
  let best = null
  for (const file of authStateFiles()) {
    const j = readJsonSafe(file)
    if (!j || typeof j !== "object") continue
    for (const [slot, record] of Object.entries(j)) {
      if (slot !== "codearts" && !slot.startsWith("codearts#")) continue
      const c = credentialFromAuthRecord(record)
      if (c && stableKeyOf(c) === stable && c.refresh_token && c.refresh_token !== cred.refresh_token && validRescue(c, cred)) {
        best = newerOf(best, c)
      }
    }
  }
  return best
}

function deadPath(token) {
  return join(durableDirOf(), `codearts-dead-${refreshKeyOf(token)}.json`)
}

function readDead(token) {
  return readJsonSafe(deadPath(token))
}

function writeDead(token, error) {
  const prev = readDead(token)
  writeJsonAtomic(deadPath(token), { at: Date.now(), firstAt: prev?.firstAt ?? Date.now(), error: String(error ?? "").slice(0, 300) })
}

function clearDead(token) {
  try {
    unlinkSync(deadPath(token))
  } catch {
    // 本来就没有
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
    // 上次进程刷到一半崩了：超过 20 秒没动就原子搬走（rename 而非 compare-then-unlink，
    // 避免两个抢者都判陈旧后互相删掉对方新锁，导致双持锁并发烧同一枚一次性 token）。
    try {
      if (Date.now() - statSync(path).mtimeMs > REFRESH_LOCK_STALE_MS) {
        const judged = readFileSync(path, "utf8")
        const stale = `${path}.stale-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
        renameSync(path, stale)
        let moved = null
        try {
          moved = readFileSync(stale, "utf8")
        } catch {
          // 搬走后读不到，按已搬走处理
        }
        if (moved !== null && moved !== judged) {
          // 我们读判陈旧与 rename 之间别人已写入新锁：原样放回，绝不抢
          try { renameSync(stale, path) } catch { /* 新锁已就位 */ }
          return false
        }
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

/** 释放锁时读回比对 pid，避免误删别人新拿到的锁。 */
function releaseOwnedLock(path, token) {
  try {
    if (readFileSync(path, "utf8") === token) unlinkSync(path)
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
  // 权威账号库里若已有同账号的新 token，直接复用，绝不烧手上这枚旧 token
  const onDisk = authoritativeCredential(cred)
  if (onDisk) {
    clearDead(token)
    return { cred: onDisk, reused: true }
  }
  // 死 token 的救援冷却：先尝试救援，救不到就不立刻把账号判死、也不反复打 STS
  const dead = readDead(token)
  const rescuedAtStart = rescueCurrent(cred)
  if (rescuedAtStart) {
    clearDead(token)
    return { cred: rescuedAtStart, reused: true }
  }
  if (dead && Date.now() - Number(dead.firstAt ?? dead.at ?? 0) > DEAD_TOKEN_EXPIRE_AFTER_MS) {
    throw Object.assign(new Error(`CodeArts 登录已失效，请重新登录：${dead.error ?? "invalid refresh token"}`), { signIn: "expired" })
  }
  if (dead && Date.now() - Number(dead.at ?? 0) < DEAD_TOKEN_COOLDOWN_MS) {
    throw Object.assign(
      new Error(`CodeArts refresh token 已失效（${dead.error ?? "used"}），救援冷却中；若未自动恢复请重新登录`),
      { signIn: "kept", code: "CODEARTS_DEAD_TOKEN", retryAfter: 30 },
    )
  }
  // 还没到续期窗口：原样返回，避免提前烧掉一次性 refresh_token
  const exp = Date.parse(String(cred?.expires_at ?? ""))
  if (!force && Number.isFinite(exp) && exp - Date.now() > REFRESH_SKIP_LEAD_MS) {
    return { cred, reused: true, skipped: true }
  }
  const dir = cacheDirOf()
  const key = refreshKeyOf(token)
  const accountKey = refreshKeyOf(stableKeyOf(cred) || token)
  const cachePath = join(dir, `codearts-refresh-${key}.json`)
  // 锁按账号而非 token：T0 与它换出的 T1 共享一把锁，杜绝跨代并发烧同一账号。
  const lockPath = join(dir, `codearts-account-${accountKey}.lock`)

  const hit = readRefreshCache(cachePath, cred)
  if (hit) return { cred: hit, reused: true }

  // 进程内单飞：同进程并发只打一次上游
  if (inflight.has(accountKey)) return inflight.get(accountKey)
  const task = (async () => {
    const deadline = Date.now() + waitMs
    let lockToken = null
    for (;;) {
      lockToken = String(process.pid)
      if (acquireLock(lockPath)) break
      if (Date.now() > deadline) {
        // 别人正在刷：不抢着再烧一次一次性 token，交给宿主下一轮
        throw Object.assign(new Error("CodeArts 续期正在其他实例进行，稍后重试"), { signIn: "kept" })
      }
      await sleep(200)
      const shared = readRefreshCache(cachePath, cred)
      if (shared) return { cred: shared, reused: true }
    }
    try {
      const again = readRefreshCache(cachePath, cred)
      if (again) return { cred: again, reused: true }
      let next
      try {
        const before = authoritativeCredential(cred)
        if (before) return { cred: before, reused: true }
        next = await refreshCredential(cred, fetcher)
      } catch (e) {
        // 旧 token 已被别人用过：先救援同账号最新凭据，再把死值记入冷却，
        // 而不是立刻把账号判死（宿主一判 expired 就永久拒绝再续期）。
        if (e?.signIn === "expired" || isDeadRefreshToken(e?.message)) {
          const rescued = rescueCurrent(cred)
          if (rescued) {
            clearDead(token)
            return { cred: rescued, reused: true }
          }
          writeDead(token, e?.message ?? e)
          throw Object.assign(
            new Error(`CodeArts refresh token 已被使用，等待救援或重新登录：${e?.message ?? e}`),
            { signIn: "kept", code: "CODEARTS_DEAD_TOKEN", retryAfter: 30 },
          )
        }
        throw e
      }
      clearDead(token)
      // 只有在真正成功换出下一代时才写账本；救援/缓存命中绝不写，
      // 否则滞后实例会把已轮换的新凭据倒退成旧 token 并反复烧死。
      writeRefreshCache(cachePath, next, cred)
      return { cred: next, reused: false }
    } finally {
      releaseOwnedLock(lockPath, lockToken)
    }
  })()
  inflight.set(accountKey, task)
  try {
    return await task
  } finally {
    inflight.delete(accountKey)
  }
}

/**
 * 续期到「可用」为止：refreshOnce 从账本/备份救回的是最新一代，但它的 access
 * 可能已经过期（账本允许过期救援）。此时必须拿救回来的 refresh_token 再向 STS
 * 真换发一次，否则调用方拿着过期 security_token 重试只会再吃 APIG.0602。
 */
export async function renewUsable(cred, { fetcher = fetch, force = true, maxHops = 2 } = {}) {
  let out = await refreshOnce(cred, { fetcher, force })
  for (let i = 0; i < maxHops && expiryOf(out.cred) <= Date.now() + 60_000 && out.cred.refresh_token; i++) {
    out = await refreshOnce(out.cred, { fetcher, force: true })
  }
  return out
}
