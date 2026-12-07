// 一次性修复：把 OAuth pending 里的新凭据写回 magpie 账号记录（绕过 magpie 未调 callback 的问题）
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const dir = join(process.env.USERPROFILE, ".config", "magpie")
const pendingPath = join(dir, "codearts-oauth-pending.json")
const authPath = join(dir, "plugin-auth.json")

const pending = JSON.parse(readFileSync(pendingPath, "utf8"))
const c = pending.token.credentials
const cred = {
  access_key_id: c.access_key_id,
  secret_access_key: c.secret_access_key,
  security_token: c.security_token,
  expires_at: c.expiration,
  refresh_token: pending.token.refresh_token,
  code_verifier: pending.codeVerifier,
  dpop_private_key_jwk: pending.privateKeyJwk,
  session_id: c.access_key_id.slice(0, 16),
}

const auth = JSON.parse(readFileSync(authPath, "utf8"))
const oldAccess = JSON.parse(auth.codearts.access)
const identity = { uid: c.access_key_id, name: "" }

// 判断是不是同一个账号：access_key_id 不同 → 新账号，写独立槽
const isSame = oldAccess.access_key_id === c.access_key_id
const key = isSame ? "codearts" : `codearts#${c.access_key_id.slice(-8)}`
const expires = Date.parse(c.expiration) || Date.now() + 3600_000

auth[key] = {
  type: "oauth",
  access: JSON.stringify(cred),
  refresh: String(cred.refresh_token ?? ""),
  expires,
  accountId: identity.uid,
  uid: identity.uid,
}
writeFileSync(authPath, JSON.stringify(auth, null, 2))
console.log("WROTE:", key, "same:", isSame, "expires:", new Date(expires).toISOString())
