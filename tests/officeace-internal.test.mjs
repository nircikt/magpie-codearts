// tests/officeace-internal.test.mjs —— OfficeAce 内部计费通道（全 mock fetch，禁止打真实上游）
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import {
  OA_FALLBACK_MODELS, OA_SUBSCRIPTION_BASE, OA_MAAS_MARKET_BASE, OA_MODELS_PATH,
  fetchOaTokenRates, filterBillableModels, oaModelEntry, maasModels,
  resetOaRatesCache, setOaLogger,
} from "../src/officeace.mjs"
import { OA_TOKEN_RATES_PATH, OA_NEVER_MODEL_IDS } from "../src/internal.mjs"

const CRED = { access_key_id: "AK", secret_access_key: "SK", security_token: "ST" }
const RATES_URL = `${OA_SUBSCRIPTION_BASE}${OA_TOKEN_RATES_PATH}`
const MODELS_URL = `${OA_MAAS_MARKET_BASE}${OA_MODELS_PATH}`
const NEVER_IDS = [...OA_NEVER_MODEL_IDS]

beforeEach(() => {
  resetOaRatesCache()
  setOaLogger(() => {})
})

/** 合成 V11 倍率表与 MaaS 注册表；所有请求只在内存里返回，不触达任何网络。 */
function routeFetch({ rates = [], ratesRaw, ratesStatus = 200, models = { data: [] }, modelsStatus = 200, capture } = {}) {
  return async (url, init) => {
    const u = String(url)
    if (capture) capture.push({ url: u, init })
    if (u === RATES_URL) {
      if (ratesStatus !== 200) return new Response("boom", { status: ratesStatus })
      if (ratesRaw !== undefined) return new Response(ratesRaw, { status: 200 })
      return new Response(JSON.stringify(rates), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (u === MODELS_URL) {
      if (modelsStatus !== 200) return new Response("boom", { status: modelsStatus })
      return new Response(JSON.stringify(models), { status: 200, headers: { "content-type": "application/json" } })
    }
    throw new Error(`mock fetch 收到意外请求：${u}`)
  }
}

const RATES_ROWS = [
  { model_name: "glm-5.3", cost_coefficient: 0.18 },
  { model_name: "kimi-k3\n", cost_coefficient: 1 },
  { model_name: "deepseek-v4.1-flash", cost_coefficient: 2.5, reasoning: true, context: 1_000_000, output: 128_000 },
]

const REGISTRY_ROWS = [
  { id: "glm-5.3", name: "GLM-5.3" },
  { id: "kimi-k3", name: "Kimi-K3" },
  { id: "deepseek-v4.1-flash", name: "DeepSeek-V4.1-Flash" },
  ...NEVER_IDS.map((id) => ({ id, name: id })),
  { id: "qwen-9", name: "Qwen-9" }, // 注册表里有，但不在倍率表（不可计费）
]
const MODELS = { data: REGISTRY_ROWS }

test("fetchOaTokenRates：V11 签名 + 规范化 + trim model_name 尾部换行 + 可选字段", async () => {
  const capture = []
  const list = await fetchOaTokenRates(CRED, routeFetch({ rates: RATES_ROWS, capture }))
  assert.equal(list.length, 3)
  assert.deepEqual(list[0], { id: "glm-5.3", name: "glm-5.3", rate: 0.18 })
  assert.deepEqual(list[1], { id: "kimi-k3", name: "kimi-k3", rate: 1 })
  assert.deepEqual(list[2], {
    id: "deepseek-v4.1-flash", name: "deepseek-v4.1-flash", rate: 2.5,
    reasoning: true, context: 1_000_000, output: 128_000,
  })
  const hit = capture.find((c) => c.url === RATES_URL)
  assert.ok(hit, "必须请求 V11 倍率表端点")
  assert.equal(hit.init.method, "GET")
  assert.match(hit.init.headers.Authorization, /^V11-HMAC-SHA256 /)
  assert.equal(hit.init.headers["X-Security-Token"], "ST")
  assert.equal(hit.init.headers["x-subscription-type"], "v2")
})

test("fetchOaTokenRates：非 2xx / 非 JSON / 无有效行 → null 并记 warn 日志", async () => {
  const logs = []
  setOaLogger((level, msg) => logs.push({ level, msg }))
  assert.equal(await fetchOaTokenRates(CRED, routeFetch({ ratesStatus: 500 })), null)
  assert.equal(await fetchOaTokenRates(CRED, routeFetch({ ratesRaw: "<html>error</html>" })), null)
  assert.equal(await fetchOaTokenRates(CRED, routeFetch({ rates: [{ model_name: "x" }] })), null)
  assert.equal(logs.length, 3)
  assert.ok(logs.every((l) => l.level === "warn"))
})

test("fetchOaTokenRates：{ data: [...] } 信封也认，model_name 尾部换行 trim", async () => {
  const list = await fetchOaTokenRates(CRED, routeFetch({
    rates: { data: [{ model_name: "glm-5.3\n", cost_coefficient: 0.18 }] },
  }))
  assert.deepEqual(list, [{ id: "glm-5.3", name: "glm-5.3", rate: 0.18 }])
})

test("filterBillableModels：只列 rates 白名单 + 三个必 404 剔除 + 名称带倍率 · x0.18", async () => {
  const rates = await fetchOaTokenRates(CRED, routeFetch({ rates: RATES_ROWS }))
  const out = filterBillableModels(REGISTRY_ROWS, rates)
  assert.deepEqual(Object.keys(out).sort(), ["deepseek-v4.1-flash", "glm-5.3", "kimi-k3"])
  for (const id of NEVER_IDS) assert.equal(out[id], undefined, `必 404 不可列：${id}`)
  assert.equal(out["qwen-9"], undefined, "注册表里非白名单 id 不可列")
  assert.equal(out["glm-5.3"].name, "GLM-5.3 · x0.18")
  assert.equal(out["deepseek-v4.1-flash"].name, "DeepSeek-V4.1-Flash · x2.5")
  assert.equal(out["kimi-k3"].name, "Kimi-K3") // rate=1 不拼 · x1
  assert.equal(out["glm-5.3"].context, 1_000_000)
  assert.equal(out["glm-5.3"].output, 128_000)
})

test("filterBillableModels：注册表行名尾部换行 trim", () => {
  const out = filterBillableModels(
    [{ id: "glm-5.3", name: "GLM-5.3\n" }],
    [{ id: "glm-5.3", name: "glm-5.3", rate: 0.18 }],
  )
  assert.equal(out["glm-5.3"].name, "GLM-5.3 · x0.18")
})

test("filterBillableModels：无行且无好表时回退静态表，仍剔必 404", () => {
  resetOaRatesCache()
  const stat = filterBillableModels(null, null)
  assert.deepEqual(Object.keys(stat).sort(), Object.keys(OA_FALLBACK_MODELS).sort())
  for (const id of NEVER_IDS) assert.equal(stat[id], undefined)
})

test("maasModels：能读到 rates 时只列可计费清单，剔除必 404 与非白名单", async () => {
  const out = await maasModels(CRED, routeFetch({ rates: RATES_ROWS, models: MODELS }))
  assert.deepEqual(Object.keys(out).sort(), ["deepseek-v4.1-flash", "glm-5.3", "kimi-k3"])
  assert.equal(out["glm-5.3"].name, "GLM-5.3 · x0.18")
  assert.equal(out["qwen-9"], undefined)
  for (const id of NEVER_IDS) assert.equal(out[id], undefined)
})

test("maasModels：rates 读取失败时保留上一份好表，不把注册表非白名单放回", async () => {
  const good = await fetchOaTokenRates(CRED, routeFetch({ rates: [{ model_name: "glm-5.3", cost_coefficient: 0.18 }] }))
  assert.equal(good.length, 1)
  const out = await maasModels(CRED, routeFetch({ ratesStatus: 500, models: MODELS }))
  assert.deepEqual(Object.keys(out), ["glm-5.3"])
  assert.equal(out["glm-5.3"].name, "GLM-5.3 · x0.18")
  assert.equal(out["qwen-9"], undefined)
  for (const id of NEVER_IDS) assert.equal(out[id], undefined)
})

test("maasModels：rates 与注册表都读不到 → 回退静态表，仍剔必 404", async () => {
  const out = await maasModels(CRED, routeFetch({ ratesStatus: 500, modelsStatus: 500 }))
  assert.ok(out)
  assert.deepEqual(Object.keys(out).sort(), Object.keys(OA_FALLBACK_MODELS).sort())
  for (const id of NEVER_IDS) assert.equal(out[id], undefined)
})

test("maasModels：rates 与注册表零交集 → 回退静态表，不返空表", async () => {
  const out = await maasModels(CRED, routeFetch({
    rates: [{ model_name: "unrelated-model", cost_coefficient: 1 }],
    models: MODELS,
  }))
  assert.deepEqual(Object.keys(out).sort(), Object.keys(OA_FALLBACK_MODELS).sort())
  for (const id of NEVER_IDS) assert.equal(out[id], undefined)
})

test("oaModelEntry：剥掉 officeace/ 前缀并产出 toModelEntry 形状的 magpie 条目", () => {
  const e = oaModelEntry({
    id: "officeace/glm-5.3", name: "GLM-5.3 · x0.18",
    context: 1_000_000, output: 128_000, rate: 0.18,
  })
  assert.equal(e.id, "glm-5.3")
  assert.equal(e.api.id, "glm-5.3")
  assert.equal(e.api.npm, "@ai-sdk/openai-compatible")
  assert.equal(e.api.url, "")
  assert.deepEqual(e.limit, { context: 1_000_000, output: 128_000 })
  assert.equal(e.free, false)
  assert.equal(e.tool_call, true)
  assert.equal(e.toolcall, true)
  assert.equal(e.reasoning, true)
  assert.deepEqual(e.modalities, { input: ["text"], output: ["text"] })
  assert.deepEqual(e.capabilities.input, { text: true, image: false, audio: false, video: false, pdf: false })
  assert.deepEqual(e.capabilities.output, { text: true, image: false, audio: false, video: false, pdf: false })
  assert.equal(e.capabilities.toolcall, true)
  assert.deepEqual(e.cost, { input: 0, output: 0, cache: { read: 0, write: 0 } })
  assert.equal(e.rate, 0.18)
})

test("oaModelEntry：无前缀 id 原样保留", () => {
  const e = oaModelEntry({ id: "kimi-k3", name: "Kimi-K3" })
  assert.equal(e.id, "kimi-k3")
  assert.equal(e.api.id, "kimi-k3")
})
