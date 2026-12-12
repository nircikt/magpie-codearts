// magpie-codearts 第 21 轮：凭据会话槽 + 落盘安全（0.3.10）。
//   R21-A  `session_id` 被注释吞掉 → 每次签发都不写会话槽，续期必换槽（TM.00001041）
//   R21-B  persistOAuthCredential 写死 ~/.config/magpie，忽略 MAGPIE_CONFIG_DIR
//   R21-C  账号库/签到账本非原子写：崩溃留半截 JSON，账号或当天领取记录全丢
// 全离线：零网络、只读写 tmpdir。
import assert from "node:assert/strict"
import test from "node:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { credentialFromTokenResponse, refreshCredential } from "../src/auth.mjs"
import { generateDpopKeyPair } from "../src/crypto.mjs"
import { persistOAuthCredential, readPendingOAuth, writePendingOAuth } from "../src/oauth.mjs"

const tempDir = () => mkdtempSync(join(tmpdir(), "codearts-r21-"))
const KEYPAIR = { privateKeyJwk: { kty: "EC", crv: "P-256", d: "synthetic", x: "x", y: "y" } }

function token(over = {}) {
  return {
    credentials: {
      access_key_id: "HSTAaaaaaaaaaaaaaaaa1111",
      secret_access_key: "sk-synthetic",
      security_token: "tok-synthetic",
      expiration: new Date(Date.now() + 3600_000).toISOString(),
      ...over,
    },
    refresh_token: "rt-synthetic",
  }
}

/** 用只有本测试知道的证书目录跑断言，结束后恢复环境。 */
function withConfigDir(fn) {
  const dir = tempDir()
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

test("R21-A 签发凭据一定带 session_id，续期沿用旧值不换槽", async () => {
  const first = credentialFromTokenResponse(token(), "verifier", KEYPAIR)
  assert.match(first.session_id ?? "", /^[0-9a-f]{32}$/u, "首次签发要生成 session_id")

  const kept = credentialFromTokenResponse(token(), "verifier", KEYPAIR, first.session_id)
  assert.equal(kept.session_id, first.session_id, "传入旧 session_id 必须原样沿用")

  const realPair = await generateDpopKeyPair()
  const again = await refreshCredential({
    ...first,
    access_key_id: "HSTAaaaaaaaaaaaaaaaa2222",
    refresh_token: "rt-synthetic",
    code_verifier: "verifier",
    dpop_private_key_jwk: realPair.privateKeyJwk,
  }, async () => new Response(JSON.stringify(token({ access_key_id: "HSTAaaaaaaaaaaaaaaaa2222" })), {
    status: 200,
    headers: { "content-type": "application/json" },
  }))
  assert.equal(again.session_id, first.session_id, "续期后会话槽必须不变")
  assert.equal(again.access_key_id, "HSTAaaaaaaaaaaaaaaaa2222")
})

test("R21-B 账号库写进 MAGPIE_CONFIG_DIR 指向的目录", () => {
  withConfigDir((dir) => {
    const key = persistOAuthCredential(token(), "verifier", KEYPAIR.privateKeyJwk)
    assert.equal(key, "codearts#aaaa1111", "新账号按 access_key_id 尾号建槽")
    const auth = JSON.parse(readFileSync(join(dir, "plugin-auth.json"), "utf8"))
    const cred = JSON.parse(auth[key].access)
    assert.equal(cred.access_key_id, "HSTAaaaaaaaaaaaaaaaa1111")
    assert.ok(cred.session_id, "落盘凭据要带 session_id")
    assert.equal(auth[key].type, "oauth")
    // 临时文件不得残留
    assert.deepEqual(readdirSync(dir).filter((n) => n.includes(".tmp-")), [])
  })
})

test("R21-B 账号库不存在时按空库处理，而不是抛异常", () => {
  withConfigDir((dir) => {
    assert.equal(existsSync(join(dir, "plugin-auth.json")), false, "前置：目录里没有账号库")
    const key = persistOAuthCredential(token(), "v", KEYPAIR.privateKeyJwk)
    assert.equal(key, "codearts#aaaa1111")
    assert.equal(existsSync(join(dir, "plugin-auth.json")), true)
  })
})

test("R21-B 同账号重复登录覆盖同一个槽，换账号才新建", () => {
  withConfigDir((dir) => {
    persistOAuthCredential(token(), "v", KEYPAIR.privateKeyJwk)
    persistOAuthCredential(token({ security_token: "tok-second" }), "v", KEYPAIR.privateKeyJwk)
    let auth = JSON.parse(readFileSync(join(dir, "plugin-auth.json"), "utf8"))
    assert.deepEqual(Object.keys(auth), ["codearts#aaaa1111"], "同 access_key_id 不新增账号槽")
    assert.equal(JSON.parse(auth["codearts#aaaa1111"].access).security_token, "tok-second")

    const other = persistOAuthCredential(token({ access_key_id: "HSTAaaaaaaaaaaaaaaaa9999" }), "v", KEYPAIR.privateKeyJwk)
    auth = JSON.parse(readFileSync(join(dir, "plugin-auth.json"), "utf8"))
    assert.equal(other, "codearts#aaaa9999")
    assert.deepEqual(Object.keys(auth).sort(), ["codearts#aaaa1111", "codearts#aaaa9999"].sort())
  })
})

test("R21-C 原子写：临时文件与 pending 文件都落在同一目录，且能被读回", () => {
  withConfigDir((dir) => {
    mkdirSync(dir, { recursive: true })
    writePendingOAuth(token(), { privateKeyJwk: KEYPAIR.privateKeyJwk }, "verifier", 12345)
    const pending = readPendingOAuth()
    assert.equal(pending?.codeVerifier, "verifier")
    assert.equal(pending?.privateKeyJwk?.d, "synthetic")
    assert.deepEqual(readdirSync(dir).filter((n) => n.includes(".tmp-")), [])
  })
})

test("R21-C 半截账号库不会把整个登录写坏（写完仍是合法 JSON）", () => {
  withConfigDir((dir) => {
    writeFileSync(join(dir, "plugin-auth.json"), "{ this is not json", { mode: 0o600 })
    assert.throws(() => persistOAuthCredential(token(), "v", KEYPAIR.privateKeyJwk), /JSON/u,
      "损坏的账号库要显式报错，静默覆盖会抹掉其它账号")
    assert.equal(readFileSync(join(dir, "plugin-auth.json"), "utf8"), "{ this is not json")
  })
})
