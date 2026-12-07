// src/usage.mjs —— CodeArts 积分（统计接口 + 积分批次）→ magpie usage 形状
import { readStats, readCreditBatches } from "./api.mjs"

const CACHE_MS = 60_000
let cache = { at: 0, key: "", value: null }

const numOr = (v) => (Number.isFinite(Number(v)) ? Number(v) : undefined)

/**
 * 读账号积分。
 *
 * 口径：
 * - `usageTotalPackageCredit` 是当前可用积分（厂商统计口径）；
 * - 各池（basic / ondemand / bonus）分开显示，能读到批次时用 amount/left 算占比，
 *   读不到就不给占比（`aside` 语义，不谎报）。
 */
export async function readUsage(cred, { fetcher = fetch, now = Date.now() } = {}) {
  const key = cred?.access_key_id ?? ""
  if (cache.value && cache.key === key && now - cache.at < CACHE_MS) return cache.value

  const stats = await readStats(cred, fetcher)
  if (!stats) {
    const value = { error: "CodeArts 积分读数异常（统计接口无响应）", windows: [], signIn: "kept" }
    cache = { at: now, key, value }
    return value
  }

  const totalLeft = numOr(stats.get("usageTotalPackageCredit")?.value)
  const tokensUsed = numOr(stats.get("usageTokenChatMessages")?.tokens)

  const batches = (await readCreditBatches(cred, fetcher).catch(() => undefined)) ?? []
  const byMetric = new Map()
  for (const b of batches) {
    const cur = byMetric.get(b.metric) ?? { amount: 0, left: 0 }
    cur.amount += b.amount
    cur.left += b.left
    byMetric.set(b.metric, cur)
  }

  const windows = []
  if (byMetric.size) {
    for (const [metric, agg] of byMetric) {
      const amount = Math.max(0, agg.amount)
      const left = Math.max(0, agg.left)
      const used = amount > 0 ? Math.round(((amount - left) / amount) * 10_000) / 100 : 0
      windows.push({
        name: metric.replace("usage", "").replace("Credit", "") || "积分",
        used,
        amount: left,
        limit: amount || null,
        unit: "积分",
        display: `剩余 ${left} · 共用 ${amount}`,
      })
    }
  }

  const balance = totalLeft !== undefined ? `CodeArts 积分余额 ${totalLeft}` : ""
  const value = {
    plan: "CodeArts",
    ...(balance ? { balance } : {}),
    windows,
    note: [
      balance ? `可用 ${balance}` : "",
      tokensUsed !== undefined ? `累计 ${tokensUsed} tokens` : "",
    ].filter(Boolean).join(" · "),
    signIn: "kept",
  }
  cache = { at: now, key, value }
  return value
}

export function clearUsageCache() {
  cache = { at: 0, key: "", value: null }
}
