// src/auth.mjs —— 凭据形状、STS 刷新、账号身份（自研实现）
import { b64Json, firstOf } from "./util.mjs"
import { generateDpopKeyPair, keyPairFromStoredJwk, signDpopJws, sha256Hex } from "./crypto.mjs"
import { utf8 } from "./util.mjs"

/** STS token 端点与 OAuth 客户端常量（厂商协议）。 */
export const STS_TOKEN_ENDPOINT = "https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens"
export const CLIENT_ID = "codearts-agent"
export const REDIRECT_PATH = "/oauth/callback"

const TOKEN_TIMEOUT_MS = 30_000

const KEYS = ["access_key_id", "secret_access_key", "security_token", "expires_at", "refresh_token", "code_verifier", "dpop_private_key_jwk"]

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
export function credentialFromTokenResponse(token, codeVerifier, keyPair) {
  const c = token?.credentials ?? {}
  return {
    access_key_id: c.access_key_id ?? "",
    secret_access_key: c.secret_access_key ?? "",
    security_token: c.security_token ?? "",
    expires_at: c.expiration ?? "",
    refresh_token: token?.refresh_token,
    code_verifier: codeVerifier,
    dpop_private_key_jwk: keyPair.privateKeyJwk,
    session_id: randomSessionSeed(),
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
  const next = credentialFromTokenResponse(token, cred.code_verifier, keyPair)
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
