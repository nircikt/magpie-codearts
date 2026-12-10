// src/checkin.mjs —— CodeArts 每日签到（「每日领取」）
// 流程（与 CodeArts IDE 同款）：GET /v1/ops/delivery → 对每个可领项
// POST /v1/ops/claim → 响应带 benefit.id 时 POST /v1/ops/confirm（否则积分 pending）。
// 幂等：已 CLAIMED 的活动判「今天已领取」；ledger 记录当天已确认的 campaignId，
// 失败/未确认的留到下次再试。outcome 走 magpie 契约六个合法值。
import { readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { beijingDay } from "./util.mjs"
import { dailyCampaigns, claimCampaign, confirmCampaign } from "./api.mjs"

const CREDIT_DAYS = 30

function ledgerFile() {
  return process.env.MAGPIE_CODEARTS_LEDGER || join(homedir(), ".config", "magpie", "codearts-checkins.json")
}

function loadLedger(day) {
  try {
    const raw = JSON.parse(readFileSync(ledgerFile(), "utf8"))
    if (raw?.day === day) {
      return { day, claimed: Array.isArray(raw.claimed) ? raw.claimed : [], unconfirmed: Array.isArray(raw.unconfirmed) ? raw.unconfirmed : [] }
    }
  } catch {
    // 首次/损坏：从空开始
  }
  return { day, claimed: [], unconfirmed: [] }
}

function saveLedger(state) {
  try {
    writeFileSync(ledgerFile(), JSON.stringify(state, null, 2))
  } catch {
    // 写失败不影响结果（下次重试）
  }
}

/** 活动项是否今天已领取。 */
export function isClaimedToday(item) {
  return Boolean(item && item?.claimable === false && ["CLAIMED", "CONFIRMED", "DONE"].includes(String(item?.status ?? "")))
}

const sameCampaign = (a, b) => String(a?.campaignId) === String(b?.campaignId)

/**
 * 跑一遍每日签到；返回 magpie checkin 的 outcome 形状，永不抛。
 */
export async function runDailyCheckin(cred, fetcher = globalThis.fetch) {
  const day = beijingDay()
  const ledger = loadLedger(day)

  const listed = await dailyCampaigns(cred, fetcher)
  if (listed.error) return { outcome: "failed", message: listed.error }
  const items = listed.items
if (!items.length) return { outcome: "inactive", message: "当前没有可领取的活动（签到已领或需要认证）" }

  const parts = []
  let granted = 0
// 初值 done：全部都是「已领/不可领」时不能报 claimed（那是假的领取成功）
  let outcome = "done"

  for (const item of items) {
    const campaignId = item?.campaignId
    if (campaignId === undefined || campaignId === null || campaignId === "") {
      parts.push("活动缺少 campaignId")
      continue
    }
    // 账本里今天已确认过 → 直接算完成
    if (ledger.claimed.includes(String(campaignId))) {
      parts.push(`${item.title ?? "签到"}（已确认）`)
      continue
    }

    // 上游说已领取（含昨天确认失败、今天仍是 CLAIMED 的）→ 补确认
    if (isClaimedToday(item) && !ledger.claimed.includes(String(campaignId))) {
      const ok = await confirmCampaign(cred, campaignId, fetcher)
      if (ok) {
        ledger.claimed.push(String(campaignId))
        parts.push(`签到补确认`)
        continue
      }
      ledger.unconfirmed.push(String(campaignId))
      parts.push(`签到确认失败（${item.status}）`)
      outcome = "failed"
      continue
    }

    if (!item.claimable) {
      parts.push(`${item.title ?? "签到"}：当前不可领取（${item.status}）`)
      continue
    }

    const claimed = await claimCampaign(cred, campaignId, fetcher)
    if (!claimed.ok) {
      parts.push(`领取失败：${claimed.message}`)
      outcome = "failed"
      continue
    }
    const benefitId = claimed.data?.benefit?.id ?? claimed.data?.benefitId ?? claimed.data?.id ?? null
    if (benefitId !== null && benefitId !== undefined) {
      const confirmed = await confirmCampaign(cred, campaignId, fetcher)
      if (!confirmed) {
        ledger.unconfirmed.push(String(campaignId))
        parts.push("领取后确认失败（积分待确认）")
        outcome = "failed"
        continue
      }
    }
    ledger.claimed.push(String(campaignId))
    const credit = Number(item?.benefitAmount) || 0
    if (credit > 0) granted += credit
    parts.push(`${item.title ?? "签到"}${credit > 0 ? ` +${credit} 积分` : ""}`)
  }

  saveLedger({ ...ledger, day })
  const message = parts.join("；")
  if (outcome === "failed" && !message.includes("失败")) {
    // 有失败项但文案没带失败字样：补一个可读标记
  }
  return { outcome: granted > 0 ? "claimed" : outcome, message }
}
