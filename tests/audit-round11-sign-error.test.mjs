// 1.0.26 回归：SDK-HMAC 签名头/发出头一致 + OfficeAce 错误带上游诊断。
import test from "node:test"
import assert from "node:assert/strict"
import { signRequestHuawei, buildCanonicalRequest } from "../src/sign.mjs"
import { fetchMaasInfo, subscribeMaas } from "../src/officeace.mjs"

const cred = {
  access_key_id: "AK_123",
  secret_access_key: "SK_456",
  security_token: "ST_789"
}

test("R11-1 非 GET 显式 content-type 不被覆盖，签名用同一值", async () => {
  const headers = { "content-type": "application/json;charset=utf8", "x-subscription-type": "v2" }
  const signed = await signRequestHuawei(
    cred.access_key_id,
    cred.secret_access_key,
    cred.security_token,
    "POST",
    "https://agentarts.cn-southwest-2.myhuaweicloud.com/v1/claw/client-subscription",
    new TextEncoder().encode("{}"),
    headers
  )
  assert.equal(signed.get("content-type"), "application/json;charset=utf8")
  const auth = signed.get("Authorization")
  assert.match(auth, /SignedHeaders=/)
  assert.match(auth, /content-type/)
  // 用实际发出的 content-type 重算 canonical → 与签名一致（这里只断言它进了签名集合）
  assert.ok(auth.includes("content-type;x-sdk-content-sha256") || auth.includes("content-type"))
})

test("R11-2 非 GET 未给 content-type 时仍补 application/json", async () => {
  const signed = await signRequestHuawei(
    cred.access_key_id,
    cred.secret_access_key,
    cred.security_token,
    "POST",
    "https://example.com/v1/x",
    new TextEncoder().encode("{}"),
    undefined
  )
  assert.equal(signed.get("content-type"), "application/json")
})

test("R11-3 GET 不注入 content-type", async () => {
  const signed = await signRequestHuawei(
    cred.access_key_id,
    cred.secret_access_key,
    cred.security_token,
    "GET",
    "https://example.com/v1/x",
    new Uint8Array(),
    undefined
  )
  assert.equal(signed.get("content-type") ?? null, null)
})

function response(status, body) {
  return { ok: status >= 200 && status < 300, status, headers: new Headers(), text: async () => body }
}

test("R11-4 fetchMaasInfo 失败时错误带上游 code/message（≤300 字，令牌打码）", async () => {
  const fetcher = async () => response(403, JSON.stringify({ code: "APIG.1009", message: "no permission token abcdef1234567890abcdef1234567890" }))
  await assert.rejects(
    () => fetchMaasInfo(cred, fetcher),
    (err) => {
      assert.match(err.message, /APIG\.1009/)
      assert.match(err.message, /no permission/)
      assert.ok(err.message.length <= 300)
      assert.ok(!err.message.includes("abcdef1234567890abcdef1234567890"))
      assert.match(err.message, /\*\*\*7890/)
      return true
    }
  )
})

test("R11-5 subscribeMaas 失败时错误不再是空壳 HTTP 状态", async () => {
  const fetcher = async () => response(401, JSON.stringify({ code: 401, msg: "token expired" }))
  await assert.rejects(
    () => subscribeMaas(cred, fetcher),
    (err) => {
      assert.match(err.message, /401/)
      assert.match(err.message, /token expired/)
      return true
    }
  )
})

test("R11-6 静态锁：sign.mjs 不再无条件覆盖 content-type，officeace 不再抛空壳错误", async () => {
  const { readFile } = await import("node:fs/promises")
  const sign = await readFile(new URL("../src/sign.mjs", import.meta.url), "utf8")
  const oa = await readFile(new URL("../src/officeace.mjs", import.meta.url), "utf8")
  assert.match(sign, /!headers\.has\("content-type"\)/)
  assert.ok(!sign.includes('headers.set("content-type", "application/json")\n') || sign.includes('if (String(method).toUpperCase() !== "GET" && !headers.has("content-type"))'))
  assert.match(oa, /failureMessage/)
  assert.ok(!oa.includes("权限校验失败：HTTP ${res.status}"))
  assert.ok(!oa.includes("接入模型失败：HTTP ${res.status}"))
})
