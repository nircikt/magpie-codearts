import assert from "node:assert/strict"
import test from "node:test"

import { signV11 } from "../src/v11.mjs"
import { officeAceCredentialOf, OA_FALLBACK_MODELS, OA_UNAVAILABLE_IDS } from "../src/officeace.mjs"
import { CodeArtsPlugin, OfficeAcePlugin } from "../index.mjs"

test("V11 签名：Authorization 含派生 scope 与必带头", () => {
  const cred = { access_key_id: "AK", secret_access_key: "SK", security_token: "ST" }
  const h = signV11("https://example.com/v1/subscription?b=2&a=1", cred, "GET", undefined, "20261207T030000Z")
  assert.equal(h["X-Security-Token"], "ST")
  assert.equal(h["x-subscription-type"], "v2")
  assert.match(h.Authorization, /^V11-HMAC-SHA256 Credential=AK\/20261207\/cn-southwest-2\/apic, SignedHeaders=/)
  assert.match(h.Authorization, /Signature=[0-9a-f]{64}$/)
})

test("V11 签名：POST 带 Content-Type 并参与签名", () => {
  const cred = { access_key_id: "AK", secret_access_key: "SK", security_token: "ST" }
  const h = signV11("https://example.com/v1/claim", cred, "POST", "{}", "20261207T030000Z")
  assert.equal(h["Content-Type"], "application/json;charset=utf8")
  assert.match(h.Authorization, /content-type/)
})

test("officeAceCredentialOf：新旧字段都认，缺三元组给 null", () => {
  const old = { type: "success", access: JSON.stringify({ access: "A", secret: "S", securityToken: "T", modelAppKey: "K" }) }
  const c = officeAceCredentialOf(old)
  assert.equal(c.access_key_id, "A")
  assert.equal(c.model_app_key, "K")
  assert.equal(officeAceCredentialOf({ type: "success", access: "{}" }), null)
})

test("一个包两个工厂：CodeArts 卡片 + OfficeAce 卡片", async () => {
  const oa = await OfficeAcePlugin({})
  assert.equal(oa.auth.provider, "officeace")
  assert.equal(oa.provider.id, "officeace")
  const oaCfg = { provider: {} }
  oa.config(oaCfg)
  assert.ok(Object.keys(oaCfg.provider.officeace.models).length >= 9)
})
test("CodeArts 插件内部也带 officeace- 前缀模型（可选路由）", async () => {
  const p = await CodeArtsPlugin({})
  assert.equal(p.auth.provider, "codearts")
  assert.equal(p.provider.id, "codearts")
  const config = { provider: {} }
  p.config(config)
  const ids = Object.keys(config.provider.codearts.models)
  assert.ok(ids.includes("GLM-5.2"))
  assert.ok(ids.some((id) => id.startsWith("officeace-")), `应有 officeace- 前缀模型: ${ids.slice(0, 12)}`)
})

test("目录白名单：404 的 id 永不出现", () => {
  assert.equal(OA_UNAVAILABLE_IDS.has("deepseek-v4-pro"), true)
  assert.ok(OA_FALLBACK_MODELS["glm-5.3"])
})
