// src/api.mjs —— CodeArts 上游端点与签名请求（自研实现）
import { utf8 } from "./util.mjs"
import { signRequestHuawei } from "./sign.mjs"

export const SNAP_HOST = "https://snap-access.cn-north-4.myhuaweicloud.com"
export const OPENGW_HOST = "https://opengw.developer.huaweicloud.com"
export const CHAT_API_BASE = `${SNAP_HOST}/api/v2`
export const STATS_URL = `${SNAP_HOST}/snap-manager/v1/statistics/plugin`
export const MODEL_BUILTIN_URL = `${SNAP_HOST}/v1/model/builtin`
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
export async function signedRequest(cred, method, url, body, { extraHeaders, timeoutMs = TIMEOUT_MS } = {}) {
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
  const res = await fetch(url, {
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
export async function readStats(cred) {
  try {
    const r = await signedRequest(cred, "GET", STATS_URL)
    if (!r.ok || !r.json) return null
    const list = Array.isArray(r.json.metrics) ? r.json.metrics : []
    const map = new Map()
    for (const m of list) {
      if (m && typeof m.name === "string") {
        map.set(m.name, { value: Number(m.value), tokens: Number(m.usage_token_num) || 0 })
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

/** 读积分批次（包 + 活动），失败给 undefined。 */
export async function readCreditBatches(cred) {
  const batches = []
  let reached = false
  for (const query of [{ packageType: "basic" }, { packageType: "ondemand" }, { packageType: "bonus" }]) {
    try {
      const r = await signedRequest(cred, "POST", CREDIT_PAGE_URL, query)
      const list = Array.isArray(r.json?.data?.list) ? r.json.data.list : Array.isArray(r.json?.list) ? r.json.list : []
      if (!r.ok || !list.length) continue
      reached = true
      for (const p of list) {
        const metric = PACKAGE_METRICS[p?.packageType]
        if (!metric) continue
        const amount = Number(p?.creditAmount) || 0
        batches.push({
          metric,
          amount,
          left: Math.max(0, amount - (Number(p?.creditUsed) || 0)),
          expiresAt: parseVendorDate(p?.expiredTime),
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

/** 模型内置目录（账号自己的），解析失败给 null。 */
export async function readBuiltinModels(cred) {
  try {
    const r = await signedRequest(cred, "GET", MODEL_BUILTIN_URL, undefined, { extraHeaders: { "content-type": "application/json" } })
    if (!r.ok || !r.json) return null
    const rows = Array.isArray(r.json.models) ? r.json.models : Array.isArray(r.json.data?.models) ? r.json.data.models : []
    if (!rows.length) return null
    return rows
      .map((m) => ({
        id: String(m?.modelId ?? m?.model_id ?? m?.id ?? "").trim(),
        name: String(m?.modelName ?? m?.name ?? "").trim(),
      }))
      .filter((m) => m.id)
  } catch {
    return null
  }
}

// ═══ 免费额度（benefit）══════════════════════════════════════════

/** 领取今日免费额度（POST /api/v1/benefit/claim，空 body），幂等。 */
export async function claimBenefit(cred) {
  try {
    const r = await signedRequest(cred, "POST", BENEFIT_CLAIM_URL, "{}")
    const code = String(r.json?.error_code ?? `HTTP ${r.status}`)
    return { ok: code === BENEFIT_OK, code, message: r.json?.error_msg ?? "" }
  } catch (e) {
    return { ok: false, network: true, code: "", message: e?.message ?? String(e) }
  }
}

/** 免费 token 池余额（GET /api/v1/user/tokens/balance）；读不到给 undefined。 */
export async function benefitBalance(cred) {
  try {
    const r = await signedRequest(cred, "GET", BENEFIT_BALANCE_URL)
    if (!r.ok || !r.json) return undefined
    return {
      balance: Number(r.json.balance) || 0,
      token: String(r.json.token ?? r.json.benefit_token ?? "").slice(0, 40),
    }
  } catch {
    return undefined
  }
}

// ═══ 每日签到（每日领取）════════════════════════════════════════

/** 「每日领取」活动列表（USER_LOGIN + 标题含 签到/每日），失败给 { error }。 */
export async function dailyCampaigns(cred) {
  try {
    const r = await signedRequest(cred, "GET", OPS_DELIVERY_URL)
    if (!r.ok || !r.json) return { error: `活动列表读取失败：HTTP ${r.status}` }
    const items = Array.isArray(r.json?.items) ? r.json.items : []
    return {
      items: items.filter(
        (it) =>
          it?.type === DAILY_CHECKIN_TYPE &&
          /签到|每日/.test(String(it?.title ?? "")),
      ),
    }
  } catch (e) {
    return { error: `活动列表读取失败：${e?.message ?? e}` }
  }
}

/** 领取一个活动项；{campaignId, channel}。失败给 { ok:false, message }。 */
export async function claimCampaign(cred, campaignId) {
  try {
    const r = await signedRequest(cred, "POST", OPS_CLAIM_URL, { campaignId, channel: OPS_CHANNEL })
    if (!r.ok) return { ok: false, code: String(r.json?.code ?? r.status), message: r.json?.message ?? `HTTP ${r.status}` }
    return { ok: true, data: r.json }
  } catch (e) {
    return { ok: false, network: true, message: e?.message ?? String(e) }
  }
}

/** 确认一笔领取（benefit.id 存在才需要）；不确认积分会一直 pending。 */
export async function confirmCampaign(cred, campaignId) {
  try {
    const r = await signedRequest(cred, "POST", OPS_CONFIRM_URL, { campaignId })
    return r.ok
  } catch {
    return false
  }
}
