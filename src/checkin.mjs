// src/checkin.mjs —— CodeArts 每日签到（「每日领取」）
// 流程（与 CodeArts IDE 同款）：GET /v1/ops/delivery → 对每个可领项
// POST /v1/ops/claim → 响应带 benefit.id 时 POST /v1/ops/confirm（否则积分 pending）。
// 幂等：已 CLAIMED 的活动判「今天已领取」；ledger 记录当天已确认的 campaignId，
// 失败/未确认的留到下次再试。outcome 走 magpie 契约六个合法值。
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { beijingDay } from "./util.mjs"
import { stableCacheKey } from "./auth.mjs"
import { dailyCampaigns, claimCampaign, confirmCampaign } from "./api.mjs"

const CREDIT_DAYS = 30
// 宿主 checkin 超时 20s：整条链共享 17s 预算，避免多活动串行撞死宿主
const CHECKIN_BUDGET_MS = 17_000

// 0.3.10：账本路径原来写死 ~/.config/magpie，忽略 MAGPIE_CONFIG_DIR（便携装机/
// 多实例时写到别的实例目录）。与 oauth.mjs 的 configDir() 保持同一解析顺序。
function ledgerFile(cred) {
  // 按账号分槽：两个账号同一天签到不能共用一份账本（原来 RMW 会互相覆盖已确认记录）
  const key = stableCacheKey(cred)
  const suffix = key ? `-${key.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40)}` : ""
  return (
    process.env.MAGPIE_CODEARTS_LEDGER ||
    join(process.env.MAGPIE_CONFIG_DIR || join(homedir(), ".config", "magpie"), `codearts-checkins${suffix}.json`)
  )
}

function loadLedger(day, cred) {
  try {
    const raw = JSON.parse(readFileSync(ledgerFile(cred), "utf8"))
    if (raw?.day === day) {
      return {
        day,
        claimed: Array.isArray(raw.claimed) ? raw.claimed : [],
        unconfirmed: Array.isArray(raw.unconfirmed) ? raw.unconfirmed : [],
        auto: raw.auto === true,
      }
    }
  } catch {
    // 首次/损坏：从空开始
  }
  return { day, claimed: [], unconfirmed: [], auto: false }
}

function saveLedger(state, cred) {
  // 0.3.10：改成原子替换。旧写法直接覆盖账本文件，进程在写一半时被杀（magpie
  // 退出、装机重启）会留下半截 JSON，下次 loadLedger 解析失败 → 当天已领取
  // 记录全部丢失 → 重复 POST claim。
  try {
    const path = ledgerFile(cred)
    mkdirSync(dirname(path), { recursive: true })
    const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
    try {
      writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 })
      renameSync(tmp, path)
    } catch (error) {
      try { unlinkSync(tmp) } catch { /* 临时文件可能没建起来 */ }
      throw error
    }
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
export function nextBeijingMidnightMs(day = beijingDay()) {
  return Date.parse(`${day}T00:00:00+08:00`) + 86_400_000
}

/** 活动项是否需要用户手动操作（实名/学生认证/OA 重新接入等）。 */
export function actionRequiredOf(items) {
  return (items ?? []).some((it) => {
    const text = `${it?.status ?? ""} ${it?.message ?? ""} ${it?.title ?? ""}`
    return /需要认证|实名认证|学生认证|重新接入|需要手动|需先激活/.test(text)
  })
}

export async function runDailyCheckin(cred, fetcher = globalThis.fetch, { auto = false, budgetMs = CHECKIN_BUDGET_MS, actionRequired = false } = {}) {
  const day = beijingDay()
  const ledger = loadLedger(day, cred)
  const until = nextBeijingMidnightMs(day)
  if (auto && ledger.auto === true) return { outcome: "done", message: "今日已自动签到", until }
  if (auto) ledger.auto = true
  const deadline = Date.now() + budgetMs
  const slice = () => Math.max(1_000, Math.min(20_000, deadline - Date.now()))
  const expired = () => Date.now() >= deadline

  const listed = await dailyCampaigns(cred, fetcher, { timeoutMs: slice() })
  if (listed.error) return { outcome: "failed", message: listed.error }
  const items = listed.items
  if (!items.length) return { outcome: "inactive", message: "当前没有可领取的活动（签到已领或需要认证）", until }

  const parts = []
  let granted = 0
// 初值 done：全部都是「已领/不可领」时不能报 claimed（那是假的领取成功）
  let outcome = "done"

  for (const item of items) {
    if (expired()) {
      parts.push("签到超时（17s 预算用尽），剩余项稍后重试")
      outcome = "failed"
      break
    }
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
      const ok = await confirmCampaign(cred, campaignId, fetcher, { timeoutMs: slice() })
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

    const claimed = await claimCampaign(cred, campaignId, fetcher, { timeoutMs: slice() })
    if (!claimed.ok) {
      parts.push(`领取失败：${claimed.message}`)
      outcome = "failed"
      continue
    }
    const benefitId = claimed.data?.benefit?.id ?? claimed.data?.benefitId ?? claimed.data?.id ?? null
    if (benefitId !== null && benefitId !== undefined) {
      const confirmed = await confirmCampaign(cred, campaignId, fetcher, { timeoutMs: slice() })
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

  saveLedger({ ...ledger, day }, cred)
  const message = parts.join("；")
  if (outcome === "failed" && !message.includes("失败")) {
    // 有失败项但文案没带失败字样：补一个可读标记
  }
  const needsAction =
    actionRequired && outcome !== "claimed" && (actionRequiredOf(items) || /需要认证|实名认证|学生认证|重新接入|需先激活|先通过触发接口激活/.test(message))
  return {
    outcome: needsAction ? "action_required" : granted > 0 ? "claimed" : outcome,
    message,
    until,
  }
}
