// src/api.mjs —— CodeArts 上游端点与签名请求（自研实现）
import { utf8 } from "./util.mjs"
import { signRequestHuawei } from "./sign.mjs"
import { stableCacheKey } from "./auth.mjs"

export const SNAP_HOST = "https://snap-access.cn-north-4.myhuaweicloud.com"
export const OPENGW_HOST = "https://opengw.developer.huaweicloud.com"
export const CHAT_API_BASE = `${SNAP_HOST}/api/v2`
export const STATS_URL = `${SNAP_HOST}/snap-manager/v1/statistics/plugin`
export const MODEL_BUILTIN_URL = `${SNAP_HOST}/v1/model/builtin`
export const MODEL_VARIANTS_URL = `${SNAP_HOST}/v1/model/thinking-variants`
export const CREDIT_PAGE_URL = `${SNAP_HOST}/snap-manager/v1/package/credit/page`
export const CREDIT_OVERVIEW_URL = `${SNAP_HOST}/v1/ops/credit/overview`
export const creditCampaignUrl = (id) => `${SNAP_HOST}/v1/ops/credit/campaign/${encodeURIComponent(id)}?pageNum=1&pageSize=100`
// 免费额度：每日领取 + 余额，免费模型调用带签名头 maas_type: benefit
export const BENEFIT_CLAIM_URL = `${OPENGW_HOST}/api/v1/benefit/claim`
export const BENEFIT_BALANCE_URL = `${OPENGW_HOST}/api/v1/user/tokens/balance`
export const BENEFIT_OK = "0000"
// 每日签到（「限时福利 → 每日领取」），与 CodeArts IDE 同款流程
export const OPS_DELIVERY_URL = `${SNAP_HOST}/v1/ops/delivery?channel=IDE`
export const OPS_CLAIM_URL = `${SNAP_HOST}/v1/ops/claim`
export const OPS_CONFIRM_URL = `${SNAP_HOST}/v1/ops/confirm`
export const OPS_CHANNEL = "IDE"
export const DAILY_CHECKIN_TYPE = "USER_LOGIN"

const TIMEOUT_MS = 20_000
const SNAP_EXTRA = { "Agent-Type": "PromptCenter", "X-Language": "zh-cn", lang: "en" }

/** 签名并发送一个请求；返回 {status, ok, text, json}。 */
export async function signedRequest(cred, method, url, body, { extraHeaders, timeoutMs = TIMEOUT_MS, fetcher = globalThis.fetch } = {}) {
  const payload = body === undefined ? new Uint8Array() : utf8(typeof body === "string" ? body : JSON.stringify(body))
  const headers = await signRequestHuawei(
    cred.access_key_id,
    cred.secret_access_key,
    cred.security_token,
    method,
    url,
    payload,
    { ...SNAP_EXTRA, ...(extraHeaders ?? {}) },
  )
  const out = new Headers()
  headers.forEach((v, k) => {
    if (k !== "host") out.set(k, v)
  })
  const res = await (typeof fetcher === "function" ? fetcher : globalThis.fetch)(url, {
    method,
    headers: out,
    ...(payload.length ? { body: payload } : {}),
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await res.text().catch(() => "")
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = null
  }
  return { status: res.status, ok: res.ok, text, json }
}

/** 读用量统计（metrics 数组），失败给 null。 */
export async function readStats(cred, fetcher = globalThis.fetch) {
  try {
const r = await signedRequest(cred, "GET", STATS_URL, undefined, { fetcher })
    if (!r.ok || !r.json) return null
    const list = Array.isArray(r.json.metrics) ? r.json.metrics : []
    const map = new Map()
    for (const m of list) {
      if (m && typeof m.name === "string") {
        // 保留厂商原始字段：出窗口要用 package_credit_amount / _remain / _expiring_amount，
        // 只留 value 的话批次接口一挂就完全没有余额可显示。
        map.set(m.name, { ...m, value: Number(m.value), tokens: Number(m.usage_token_num) || 0 })
      }
    }
    return map
  } catch {
    return null
  }
}

const PACKAGE_METRICS = {
  basic: "usageBasicPackageCredit",
  ondemand: "usageOnDemandPackageCredit",
  bonus: "usageBonusPackageCredit",
}

// `package/credit/page` 在部分环境根本没发布（回 `APIG.0101 404 API does not exist`）。
// 不记下来的话每次读额度都要白跑两三个请求；挂掉后一小时内不再试。
let creditPageDeadUntil = 0
export function resetCreditPageBreaker() {
  creditPageDeadUntil = 0
}

/** 读积分批次（包 + 活动），失败给 undefined。批次只用来补「到期/即将过期」，缺了不影响出窗口。 */
export async function readCreditBatches(cred, fetcher = globalThis.fetch) {
  if (Date.now() < creditPageDeadUntil) return undefined
  const batches = []
  let reached = false
  // 上游形状：一次查 basic+ondemand，另一次查 bonus；多带排序字段
  for (const packageTypes of [["basic", "ondemand"], ["bonus"]]) {
    try {
      const r = await signedRequest(cred, "POST", CREDIT_PAGE_URL, {
        pageNum: 1,
        pageSize: 100,
        sortField: "created_time",
        sortOrder: "desc",
        packageTypes,
      }, { fetcher })
      if (r.status === 404 || /APIG\.0101/.test(r.text ?? "")) {
        creditPageDeadUntil = Date.now() + 3600_000
        return undefined
      }
      const list = Array.isArray(r.json?.data?.list) ? r.json.data.list : Array.isArray(r.json?.list) ? r.json.list : []
      if (!r.ok || !list.length) continue
      reached = true
      for (const p of list) {
        const metric = PACKAGE_METRICS[p?.packageType]
        if (!metric) continue
        const amount = Number(p?.creditAmount ?? p?.credit_amount) || 0
        const used = Number(p?.creditUsed ?? p?.credit_used) || 0
        batches.push({
          metric,
          amount,
          left: Math.max(0, amount - used),
          expiresAt: parseVendorDate(p?.expiredTime ?? p?.expired_time),
        })
      }
    } catch {
      // 单页失败不影响其余
    }
  }
  if (!reached) return undefined
  return batches
}

/** 厂商日期（`2026-12-30 23:59:59` 之类）→ epoch ms，解析不了给 0。 */
export function parseVendorDate(value) {
  if (typeof value !== "string" || !value.trim()) return 0
  const s = value.trim().replace(" ", "T")
  const ms = Date.parse(/T\d{2}:\d{2}$/.test(s) ? `${s}:00` : s)
  return Number.isFinite(ms) ? ms : 0
}

/** 服务端公布的思考档位（按模型 id）；解析失败给 null。 */
export async function readThinkingVariants(cred, fetcher = globalThis.fetch, { timeoutMs = 6_000 } = {}) {
  try {
    const r = await signedRequest(cred, "GET", MODEL_VARIANTS_URL, undefined, {
      extraHeaders: { "content-type": "application/json" },
      fetcher,
      timeoutMs,
    })
    if (!r.ok || !r.json) return null
    const rows = Array.isArray(r.json) ? r.json : Array.isArray(r.json.variants) ? r.json.variants : Array.isArray(r.json.data) ? r.json.data : []
    const out = {}
    for (const row of rows) {
      const id = String(row?.modelId ?? row?.model_id ?? row?.id ?? "").trim()
      if (!id) continue
      const raw = row?.variants ?? row?.thinkingVariants ?? row?.efforts ?? row?.levels ?? []
      const list = (Array.isArray(raw) ? raw : String(raw).split(","))
        .map((v) => String(typeof v === "object" ? (v?.level ?? v?.name ?? v?.effort ?? "") : v).trim().toLowerCase())
        .filter((v) => ["low", "medium", "high"].includes(v))
      if (list.length) out[id] = [...new Set(list)]
    }
    return Object.keys(out).length ? out : null
  } catch {
    return null
  }
}

/** 模型内置目录（账号自己的），解析失败给 null。 */
export async function readBuiltinModels(cred, fetcher = globalThis.fetch) {
  try {
    // 官网实测 200 形状是 `{count, builtinModels:[…]}`（Agent-Type: PromptCenter）；
    // 旧版只读 `models`/`data.models`，导致 live 目录永远为空、9 个内部模型全被静态表盖掉。
    const r = await signedRequest(cred, "GET", MODEL_BUILTIN_URL, undefined, { extraHeaders: { "content-type": "application/json" }, fetcher })
    if (!r.ok || !r.json) return null
    const rows = Array.isArray(r.json.builtinModels)
      ? r.json.builtinModels
      : Array.isArray(r.json.models)
        ? r.json.models
        : Array.isArray(r.json.data?.models)
          ? r.json.data.models
          : []
    if (!rows.length) return null
    return rows
      .map((m) => ({
        id: String(m?.modelId ?? m?.model_id ?? m?.id ?? "").trim(),
        name: String(m?.modelName ?? m?.name ?? "").trim(),
        context: Number(m?.context_window ?? m?.contextWindow) || 0,
        output: Number(m?.max_tokens ?? m?.maxTokens) || 0,
        supportsImages: m?.supports_images === true || m?.supportsImages === true,
        channelSource: String(m?.channel_source ?? m?.channelSource ?? ""),
        provider: String(m?.provider ?? ""),
        ratio: String(m?.credit?.[0]?.ratio_display ?? m?.credit?.[0]?.ratio ?? ""),
        offPeakRatio: String(m?.credit?.[1]?.ratio_display ?? ""),
        enabled: m?.enable !== false && m?.display_enabled !== false,
      }))
      .filter((m) => m.id)
  } catch {
    return null
  }
}

// ═══ 免费额度（benefit）══════════════════════════════════════════

/** 领取今日免费额度（POST /api/v1/benefit/claim，空 body），幂等。 */
export async function claimBenefit(cred, fetcher = globalThis.fetch) {
  try {
const r = await signedRequest(cred, "POST", BENEFIT_CLAIM_URL, "{}", { fetcher })
    const code = String(r.json?.error_code ?? `HTTP ${r.status}`)
    return { ok: code === BENEFIT_OK, code, message: r.json?.error_msg ?? "" }
  } catch (e) {
    return { ok: false, network: true, code: "", message: e?.message ?? String(e) }
  }
}

/** 免费 token 池余额（GET /api/v1/user/tokens/balance）；读不到给 undefined。
 * 60s 缓存：usage() 每次读卡都问一遍余额是白跑往返（额度变化以分钟计）。 */
const benefitBalanceCache = new Map() // stableKey -> { at, value }
export async function benefitBalance(cred, fetcher = globalThis.fetch) {
  const key = stableCacheKey(cred)
  if (!key) return undefined
  const hit = benefitBalanceCache.get(key)
  if (hit && Date.now() - hit.at < 60_000) return hit.value
  try {
    const r = await signedRequest(cred, "GET", BENEFIT_BALANCE_URL, undefined, { fetcher })
    if (!r.ok || !r.json) return undefined
    const value = {
      balance: Number(r.json.balance) || 0,
      token: String(r.json.token ?? r.json.benefit_token ?? "").slice(0, 40),
    }
    benefitBalanceCache.set(key, { at: Date.now(), value })
    return value
  } catch {
    return undefined
  }
}

// ═══ 每日签到（每日领取）════════════════════════════════════════

/**
 * 「活动福利」清单（`/v1/ops/delivery?channel=IDE`）。
 *
 * 两个实测坑（2026-12-08/10 复现）：
 * 1. 数据在 `data.items`，不是顶层 `items` —— 只读顶层永远得到空数组，
 *    签到每天静默返回「当前没有每日领取活动」，白丢当天额度。
 * 2. 领所有 `claimable === true` 的活动（每日签到 + 一次性福利）；
 *    `claimable:false` 的是「需学生/实名认证」「已领」「已到账」，跳过。
 *    认证类活动（STUDENT_CERTIFIED）直连 claim 会被服务端回
 *    `40001 该活动类型需要先通过触发接口激活`，所以只认 claimable。
 */
export async function dailyCampaigns(cred, fetcher = globalThis.fetch, { timeoutMs } = {}) {
  try {
const r = await signedRequest(cred, "GET", OPS_DELIVERY_URL, undefined, { fetcher, ...(timeoutMs ? { timeoutMs } : {}) })
    if (!r.ok || !r.json) return { error: `活动列表读取失败：HTTP ${r.status}` }
    const items = Array.isArray(r.json?.data?.items)
      ? r.json.data.items
      : Array.isArray(r.json?.items)
        ? r.json.items
        : []
    return { items: items.filter((it) => it?.claimable === true) }
  } catch (e) {
    return { error: `活动列表读取失败：${e?.message ?? e}` }
  }
}

/** 领取一个活动项；{campaignId, channel}。失败给 { ok:false, message }。 */
export async function claimCampaign(cred, campaignId, fetcher = globalThis.fetch, { timeoutMs } = {}) {
  try {
const r = await signedRequest(cred, "POST", OPS_CLAIM_URL, { campaignId, channel: OPS_CHANNEL }, { fetcher, ...(timeoutMs ? { timeoutMs } : {}) })
    if (!r.ok) return { ok: false, code: String(r.json?.code ?? r.status), message: r.json?.message ?? `HTTP ${r.status}` }
    return { ok: true, data: r.json }
  } catch (e) {
    return { ok: false, network: true, message: e?.message ?? String(e) }
  }
}

/** 确认一笔领取（benefit.id 存在才需要）；不确认积分会一直 pending。 */
export async function confirmCampaign(cred, campaignId, fetcher = globalThis.fetch, { timeoutMs } = {}) {
  try {
const r = await signedRequest(cred, "POST", OPS_CONFIRM_URL, { campaignId }, { fetcher, ...(timeoutMs ? { timeoutMs } : {}) })
    return r.ok
  } catch {
    return false
  }
}
