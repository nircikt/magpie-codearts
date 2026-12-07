// 重新登录 CodeArts：生成授权 URL，回调后把新凭据写回 magpie 账号。
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { startOAuthFlow } from "../src/oauth.mjs"
import { credentialFromTokenResponse, accountIdentityOf } from "../src/auth.mjs"

const cfg = process.env.USERPROFILE
const authPath = join(cfg, ".config", "magpie", "plugin-auth.json")

const flow = await startOAuthFlow({ timeoutMs: 600_000 })
console.log("AUTH_URL:" + flow.loginUrl)
console.log("waiting for browser callback on 127.0.0.1:" + flow.port)

try {
  const { token, keyPair, codeVerifier } = await flow.done
  const cred = credentialFromTokenResponse(token, codeVerifier, keyPair)
  const identity = accountIdentityOf(cred)
  const record = {
    type: "oauth",
    access: JSON.stringify(cred),
    refresh: String(cred.refresh_token ?? ""),
    expires: Date.parse(String(cred.expires_at ?? "")) || Date.now() + 3600_000,
    ...(identity.id ? { accountId: identity.id } : {}),
    ...(identity.name ? { name: identity.name } : {}),
  }
  const all = JSON.parse(readFileSync(authPath, "utf8"))
  all.codearts = { ...(all.codearts ?? {}), ...record }
  writeFileSync(authPath, JSON.stringify(all, null, 2))
  console.log("SAVED: account " + (identity.id || "(no id)") + ", expires " + cred.expires_at)
} catch (e) {
  console.error("LOGIN_FAILED: " + (e?.message ?? e))
  process.exitCode = 1
}
