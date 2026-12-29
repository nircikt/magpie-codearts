// src/riskguard.mjs —— 连续上游错误本地护栏（fail-closed，避免换号/重试刷屏）
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { stableCacheKey } from "./auth.mjs"

const THRESHOLD = 8
const COOLDOWN_MS = 5 * 60_000
const WINDOW_MS = 10 * 60_000

const fileOf = () =>
  join(process.env.MAGPIE_CACHE_DIR || join(homedir(), ".cache", "magpie"), "codearts-risk-guard.json")

function load() {
  try {
    const j = JSON.parse(readFileSync(fileOf(), "utf8"))
    return j && typeof j === "object" && !Array.isArray(j) ? j : {}
  } catch {
    return {}
  }
}

function save(all) {
  try {
    const path = fileOf()
    mkdirSync(join(path, ".."), { recursive: true })
    const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
    writeFileSync(tmp, JSON.stringify(all))
    renameSync(tmp, path)
  } catch {
    // 写不进去只少一次护栏
  }
}

/** 返回冷却剩余秒数（0 = 放行）。 */
export function guardBlocked(cred, now = Date.now()) {
  const key = stableCacheKey(cred)
  if (!key) return 0
  const row = load()[key]
  if (!row) return 0
  if (Number(row.until) > now) return Math.ceil((Number(row.until) - now) / 1000)
  if (Number(row.at) < now - WINDOW_MS) return 0
  return 0
}

/** 记录一次请求结果；连续 429/503/5xx 达阈值后进入冷却。 */
export function noteOutcome(cred, status, { at = Date.now(), enabled = true } = {}) {
  if (!enabled) return
  const key = stableCacheKey(cred)
  if (!key) return
  const all = load()
  const row = Number(all[key]?.at) >= at - WINDOW_MS ? all[key] : { count: 0 }
  const bad = status === 429 || status === 503 || status >= 500
  row.count = bad ? Number(row.count || 0) + 1 : 0
  row.at = at
  if (!bad) delete row.until
  if (row.count >= THRESHOLD) {
    row.until = at + COOLDOWN_MS
    row.count = 0
  }
  all[key] = row
  save(all)
}

export function clearGuard(cred) {
  const key = stableCacheKey(cred)
  if (!key) return
  const all = load()
  delete all[key]
  save(all)
}
