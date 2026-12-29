// src/localusage.mjs —— 本机请求用量与会话槽占用（逐账号/逐模型，不依赖厂商额度接口）
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { stableCacheKey } from "./auth.mjs"
import { beijingDay } from "./util.mjs"

const MAX_ROWS = 4000
const KEEP_DAYS = 30
const slots = new Map() // accountKey -> Set<tag>

const fileOf = () =>
  join(process.env.MAGPIE_CACHE_DIR || join(homedir(), ".cache", "magpie"), "codearts-local-usage.json")

export function slotEnter(cred, tag = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`) {
  const key = stableCacheKey(cred) || "unknown"
  if (!slots.has(key)) slots.set(key, new Set())
  slots.get(key).add(tag)
  return tag
}

export function slotLeave(cred, tag) {
  const key = stableCacheKey(cred) || "unknown"
  const set = slots.get(key)
  if (set) {
    set.delete(tag)
    if (!set.size) slots.delete(key)
  }
}

export function slotCount(cred) {
  return slots.get(stableCacheKey(cred) || "unknown")?.size ?? 0
}

export function readLocalUsage() {
  try {
    const j = JSON.parse(readFileSync(fileOf(), "utf8"))
    if (j && typeof j === "object" && Array.isArray(j.rows)) return j
  } catch {
    // 损坏/缺失当作空
  }
  return { rows: [] }
}

export function recordLocalUsage(cred, { model = "", promptTokens = 0, completionTokens = 0, status = 200, fallback = false, at = Date.now() } = {}) {
  try {
    const data = readLocalUsage()
    const day = beijingDay(at)
    const cutoff = at - KEEP_DAYS * 86_400_000
    const rows = data.rows.filter((r) => Number(r.at) >= cutoff)
    rows.push({
      at,
      day,
      account: stableCacheKey(cred) || "unknown",
      model: String(model),
      prompt: Math.max(0, Number(promptTokens) || 0),
      completion: Math.max(0, Number(completionTokens) || 0),
      status: Number(status) || 0,
      ...(fallback ? { fallback: true } : {}),
    })
    const path = fileOf()
    mkdirSync(join(path, ".."), { recursive: true })
    const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
    writeFileSync(tmp, JSON.stringify({ rows: rows.slice(-MAX_ROWS) }))
    renameSync(tmp, path)
  } catch {
    // 统计失败绝不影响请求
  }
}

/** 给 usage.note 追加一行紧凑的本机统计（解释槽位等待与本机实际消耗）。 */
export function localUsageNote(cred, { day = beijingDay(), maxSlots = 3 } = {}) {
  const key = stableCacheKey(cred)
  if (!key) return ""
  const mine = readLocalUsage().rows.filter((r) => r.day === day && r.account === key)
  const tokens = mine.reduce((n, r) => n + (Number(r.prompt) || 0) + (Number(r.completion) || 0), 0)
  const slots = slotCount(cred)
  const compact = (n) => (n >= 1e8 ? `${(n / 1e8).toFixed(2)}亿` : n >= 1e4 ? `${(n / 1e4).toFixed(1)}万` : String(n))
  return `本机今日 ${mine.length} 次 · ${compact(tokens)} tokens · 槽位 ${slots}/${maxSlots}`
}
