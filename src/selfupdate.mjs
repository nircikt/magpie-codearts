// src/selfupdate.mjs —— opt-in 自更新：只更新本插件（单包 pinned 安装），不重启 magpie
// magpie 只自动更新 @magpie-community/*；git 源第三方插件永远只提示。
// 这里读 GitHub API 的 main SHA，与已装 SHA 比较；用户显式打开 selfUpdate 后才执行安装。
// 所有失败都静默：更新检查绝不拖慢或打断登录/额度/对话。
import { execFile } from "node:child_process"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const REPO = "nircikt/magpie-codearts"
const API = `https://api.github.com/repos/${REPO}/commits/main`
const THROTTLE_MS = 6 * 3600_000
const LOCK_MS = 10 * 60_000

const stateFile = () =>
  join(process.env.MAGPIE_CACHE_DIR || join(homedir(), ".cache", "magpie"), "codearts-selfupdate.json")

function loadState() {
  try {
    const j = JSON.parse(readFileSync(stateFile(), "utf8"))
    return j && typeof j === "object" ? j : {}
  } catch {
    return {}
  }
}

function saveState(state) {
  try {
    const path = stateFile()
    mkdirSync(join(path, ".."), { recursive: true })
    const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
    writeFileSync(tmp, JSON.stringify(state))
    renameSync(tmp, path)
  } catch {
    // 忽略
  }
}

export async function latestSha({ fetcher = globalThis.fetch, timeoutMs = 5_000 } = {}) {
  try {
    const res = await fetcher(API, { headers: { accept: "application/vnd.github+json", "user-agent": "magpie-codearts" }, signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return ""
    const j = await res.json()
    return String(j?.sha ?? "")
  } catch {
    return ""
  }
}

export function installedSha() {
  return String(process.env.MAGPIE_CODEARTS_SHA ?? "").trim()
}

function defaultRunner(spec) {
  return new Promise((resolve) => {
    const exe = process.env.MAGPIE_EXE || "magpie"
    execFile(exe, ["plugin", "add", spec], { timeout: 120_000, stdio: "ignore" }, (error) => resolve(!error))
  })
}

/**
 * @returns {{status:"updated"|"available"|"current"|"skipped"|"error", sha:string}}
 */
export async function maybeSelfUpdate({ enabled = false, current = installedSha(), fetcher = globalThis.fetch, runner = defaultRunner, now = Date.now() } = {}) {
  const state = loadState()
  if (state.lockUntil && Number(state.lockUntil) > now) return { status: "skipped", sha: "" }
  if (state.at && now - Number(state.at) < THROTTLE_MS && !enabled) return { status: "skipped", sha: state.sha ?? "" }
  const sha = await latestSha({ fetcher })
  state.at = now
  state.sha = sha
  if (!sha) {
    saveState(state)
    return { status: "error", sha: "" }
  }
  const same = current && sha.slice(0, 7) === current.slice(0, 7)
  if (same) {
    saveState(state)
    return { status: "current", sha }
  }
  if (!enabled) {
    saveState(state)
    return { status: "available", sha }
  }
  state.lockUntil = now + LOCK_MS
  saveState(state)
  const ok = await runner(`github:${REPO}#${sha}`)
  state.lockUntil = 0
  saveState(state)
  return { status: ok ? "updated" : "error", sha }
}

export const __internal = { stateFile, API }
