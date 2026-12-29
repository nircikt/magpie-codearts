// src/usage.mjs —— CodeArts 积分（统计接口 + 积分批次）→ magpie usage 形状
import { readStats, readCreditBatches } from "./api.mjs"
import { stableCacheKey } from "./auth.mjs"

const CACHE_MS = 60_000
// 失败只缓存 5s：宿主下一轮读卡就该重试，别把一次抖动锁一分钟（skill §4）
const FAIL_CACHE_MS = 5_000
// 按账号分槽 + inflight 去重：双账号交替时原单槽缓存每次 miss，统计接口白打。
const cache = new Map() // stableKey -> { at, value }
const inflight = new Map() // stableKey -> Promise<value>

const numOr = (v) => (Number.isFinite(Number(v)) ? Number(v) : undefined)

/**
 * 窗口名与顺序。`总积分` 是能参与路由的那一个，其余桶标 `aside`
 * （只展示、不参与选账号），否则空桶会把请求从有额度的账号上抢走。
 */
const CREDIT_WINDOWS = [
  { metric: "usageTotalPackageCredit", name: "总积分", aside: false },
  { metric: "usageBasicPackageCredit", name: "基础包", aside: true },
  { metric: "usageOnDemandPackageCredit", name: "按需包", aside: true },
  { metric: "usageBonusPackageCredit", name: "赠送包", aside: true },
]

/**
 * 读账号积分。
 *
 * 口径（2026-12-10 实测 `statistics/plugin` 原始响应）：
 * ```
 * usageTotalPackageCredit: package_credit_amount 16500 / _used 10539.39 / _remain 5960.61
 *                          / _expiring_amount 0 / _available 5960.61
 * usageBasicPackageCredit: 500 / 500 / 0
 * ```
 * - 余额取 `package_credit_remain`（不是 `value`，`value` 是已用百分比）；
 * - `package/credit/page` 在部分环境 404，所以**窗口只从 metrics 出**，
 *   批次仅用来补「到期时间/即将过期」——批次挂了余额也要照常显示；
 * - 厂商没报额度就省略 `used`（填 0 = 已用尽，会被路由当空账号）。
 */
export async function readUsage(cred, { fetcher = fetch, now = Date.now() } = {}) {
  const key = stableCacheKey(cred)
  if (!key) return { error: "CodeArts 凭据缺少稳定账号身份", windows: [], signIn: "kept" }
  const hit = cache.get(key)
  if (hit && now - hit.at < (hit.value?.error ? FAIL_CACHE_MS : CACHE_MS)) return hit.value
  if (inflight.has(key)) return inflight.get(key)
  const task = (async () => {
    const value = await loadUsage(cred, { fetcher, now })
    cache.set(key, { at: now, value })
    return value
  })().finally(() => inflight.delete(key))
  inflight.set(key, task)
  return task
}

async function loadUsage(cred, { fetcher, now }) {
  const stats = await readStats(cred, fetcher)
  if (!stats) {
    const value = { error: "CodeArts 积分读数异常（统计接口无响应）", windows: [], signIn: "kept" }
    return value
  }

  // 批次（可能整片 404）：只用来补到期信息，失败静默
  const batches = (await readCreditBatches(cred, fetcher).catch(() => undefined)) ?? []
  const expiring = new Map()
  for (const b of batches) {
    if (!b.expiresAt) continue
    const cur = expiring.get(b.metric) ?? { soon: 0, soonAt: 0, lastAt: 0 }
    // 最早到期的那批 = 这笔额度什么时候开始掉
    if (!cur.soonAt || b.expiresAt < cur.soonAt) {
      cur.soonAt = b.expiresAt
      cur.soon = b.left
    }
    cur.lastAt = Math.max(cur.lastAt, b.expiresAt)
    expiring.set(b.metric, cur)
  }

  const windows = []
  for (const w of CREDIT_WINDOWS) {
    const m = stats.get(w.metric)
    if (!m || m.show === false) continue
    const amount = numOr(m.package_credit_amount)
    const remain = numOr(m.package_credit_remain ?? m.package_credit_available)
    const left = remain !== undefined ? Math.max(0, remain) : numOr(m.package_credit_available)
    if (left === undefined) continue
    if (!amount && left <= 0) continue // 空桶不显示

    const used = amount && amount > 0 ? Math.round(((amount - left) / amount) * 10_000) / 100 : undefined
    const ex = expiring.get(w.metric)
    const expiringLeft = numOr(m.package_credit_expiring_amount) || 0
    const soonText = expiringLeft > 0
      ? `${expiringLeft} 即将过期`
      : ex?.soon > 0 && ex.soonAt
        ? `${ex.soon} 于 ${new Date(ex.soonAt).toISOString().slice(5, 10)} 到期`
        : ""

    windows.push({
      name: w.name,
      ...(used !== undefined ? { used } : {}),
      amount: left,
      ...(amount ? { limit: amount } : {}),
      unit: "积分",
      ...(w.aside ? { aside: true } : {}),
      ...(expiringLeft > 0 ? { expiring: expiringLeft } : {}),
      ...(ex?.lastAt ? { resetsAt: ex.lastAt, runsOutAt: ex.lastAt } : {}),
      display: `剩余 ${fmt(left)}${amount ? ` / ${fmt(amount)}` : ""}${soonText ? ` · ${soonText}` : ""}`,
    })
  }

  // token 套餐（国际站/企业版）：只有厂商确实报了套餐量才出窗
  const tokenMetric = stats.get("usageTokenChatMessages")
  const tokenTotal = numOr(tokenMetric?.package_token_amount)
  const tokenUsed = numOr(tokenMetric?.usage_token_num)
  if (tokenTotal && tokenTotal > 1 && tokenUsed !== undefined) {
    windows.push({
      name: "Token 套餐",
      used: Math.min(100, Math.round((tokenUsed / tokenTotal) * 10_000) / 100),
      amount: Math.max(0, tokenTotal - tokenUsed),
      limit: tokenTotal,
      unit: "tokens",
      display: `剩余 ${fmt(tokenTotal - tokenUsed)} / ${fmt(tokenTotal)} tokens`,
    })
  }

  const totalLeft = numOr(stats.get("usageTotalPackageCredit")?.package_credit_remain)
  const balance = totalLeft !== undefined ? `CodeArts 积分余额 ${fmt(totalLeft)}` : ""
  const value = {
    plan: "CodeArts",
    ...(balance ? { balance } : {}),
    ...(windows.length ? { windows } : { error: "CodeArts 积分读取成功，但厂商没有返回任何额度窗口" }),
    note: [
      balance ? `可用 ${fmt(totalLeft)}` : "",
      tokenUsed !== undefined && tokenUsed > 0 ? `累计 ${fmt(tokenUsed)} tokens` : "",
    ].filter(Boolean).join(" · "),
    signIn: "kept",
  }
  return value
}

/** 1.66万 / 6.14亿 这种紧凑写法：卡片宽度有限，长数字会挤掉右侧。 */
function fmt(n) {
  const v = Number(n)
  if (!Number.isFinite(v)) return String(n)
  if (Math.abs(v) >= 1e8) return `${(v / 1e8).toFixed(2).replace(/\.?0+$/, "")}亿`
  if (Math.abs(v) >= 10_000) return `${(v / 10_000).toFixed(2).replace(/\.?0+$/, "")}万`
  return v % 1 === 0 ? String(v) : v.toFixed(2).replace(/0+$/, "").replace(/\.$/, "")
}

export function clearUsageCache() {
  cache.clear()
  inflight.clear()
}
