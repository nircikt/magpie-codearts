// magpie-codearts 0.3.16 回归：一次 OAuth 登录只应产生一个账号（0.3.15 会冒出两个）。
//  根因：插件回调服务器直写 plugin-auth.json 时用 access_key_id 前缀当 accountId，
//  而宿主回调写回用 accountIdentityOf() 的 IAM principal_urn —— 同一 login 两个 user。
//  附带修：pending 原子写 + callback 等 flow.done 后取同枚 session_id。
// 全离线：零网络、只读写 tmpdir，所有凭据均为合成值。
import assert from "node:assert/strict"
import test from "node:test"
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { accountIdentityOf, credentialFromTokenResponse } from "../src/auth.mjs"
import { persistOAuthCredential, readPendingOAuth, writePendingOAuth } from "../src/oauth.mjs"

const KEYPAIR = { privateKeyJwk: { kty: "EC", crv: "P-256", d: "synthetic", x: "x", y: "y" } }
const URN = "iam::01a2bbc9b6b87319a5175b5a0579fbc7:user:synthetic-user"
const b64url = (v) => Buffer.from(JSON.stringify(v)).toString("base64url")

function token(over = {}) {
  const profile = b64url({ principal_urn: URN })
  const refresh = `h.${b64url({ user_profile: profile })}.s`
  return {
    credentials: {
      access_key_id: "HSTA1234567890ABCDEF",
      secret_access_key: "sk-synthetic",
      security_token: "st-synthetic",
      expiration: new Date(Date.now() + 3600_000).toISOString(),
      ...over,
    },
    refresh_token: refresh,
  }
}

function withConfigDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "codearts-dup-"))
  const saved = process.env.MAGPIE_CONFIG_DIR
  process.env.MAGPIE_CONFIG_DIR = dir
  try {
    return fn(dir)
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_CONFIG_DIR
    else process.env.MAGPIE_CONFIG_DIR = saved
    rmSync(dir, { recursive: true, force: true })
  }
}

test("D1 直写账号库与宿主回调共用同一 IAM 身份，不再一分二", () => {
  withConfigDir((dir) => {
    const t = token()
    const key = persistOAuthCredential(t, "verifier", KEYPAIR.privateKeyJwk)
    const auth = JSON.parse(readFileSync(join(dir, "plugin-auth.json"), "utf8"))
    const fromHost = credentialFromTokenResponse(t, "verifier", KEYPAIR, "session-1")
    const identity = accountIdentityOf(fromHost)

    assert.equal(identity.id, URN, "前置：宿主回调解析出 IAM principal_urn")
    assert.equal(auth[key].accountId, identity.id, "直写 accountId 必须等于宿主回调的 accountId")
    assert.equal(auth[key].uid, identity.id, "直写 uid 必须等于宿主回调的 uid")
    assert.notEqual(auth[key].accountId, "HSTA1234567890AB", "不得再用 access_key_id 前缀当身份")
  })
})

test("D2 无 user_profile 时回退 access_key_id 前缀，兼容旧凭据", () => {
  withConfigDir((dir) => {
    const t = token()
    t.refresh_token = "plain-refresh-token"
    const key = persistOAuthCredential(t, "verifier", KEYPAIR.privateKeyJwk)
    const auth = JSON.parse(readFileSync(join(dir, "plugin-auth.json"), "utf8"))
    assert.equal(auth[key].accountId, "HSTA1234567890AB")
    assert.equal(auth[key].uid, "HSTA1234567890AB")
  })
})

test("D3 pending 原子写，回调与直写共用同一 session_id", () => {
  withConfigDir((dir) => {
    const t = token()
    writePendingOAuth(t, KEYPAIR, "verifier", 12345)
    const pending = readPendingOAuth()
    assert.ok(pending?.sessionId, "pending 必须带 sessionId")
    assert.deepEqual(readdirSync(dir).filter((n) => n.includes(".tmp-")), [], "无临时文件残留")

    const key = persistOAuthCredential(t, "verifier", KEYPAIR.privateKeyJwk, "codearts", pending.sessionId)
    const auth = JSON.parse(readFileSync(join(dir, "plugin-auth.json"), "utf8"))
    const direct = JSON.parse(auth[key].access)
    const fromHost = credentialFromTokenResponse(t, "verifier", KEYPAIR, pending.sessionId)
    assert.equal(direct.session_id, pending.sessionId)
    assert.equal(fromHost.session_id, direct.session_id, "宿主回调与直写 session_id 必须一致")
    assert.equal(accountIdentityOf(fromHost).id, auth[key].accountId)
  })
})
