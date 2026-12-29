// src/invite.mjs —— CodeArts 自动邀请好友赚积分（opt-in；协议实测见 magpie-officeace/src/codearts/invite.mjs）
// GET  /v1/ops/delivery?channel=IDE          → 活动列表（type invite/INVITE_USER）
// POST /v1/ops/invite/generate {campaignId, channel:"IDE"} → data.inviteUrl / inviteCode
// POST /v1/ops/invite/confirm-by-code?inviteCode=…          → 确认（无 body）
import { mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { signedRequest } from "./api.mjs"
import { beijingDay } from "./util.mjs"
import { stableCacheKey } from "./auth.mjs"

const HOST = "https://snap-access.cn-north-4.myhuaweicloud.com"
const DELIVERY_URL = `${HOST}/v1/ops/delivery?channel=IDE`
const GENERATE_URL = `${HOST}/v1/ops/invite/generate`
const CONFIRM_URL = `${HOST}/v1/ops/invite/confirm-by-code`
const CHANNEL = "IDE"

function ledgerFile(cred) {
  const key = stableCacheKey(cred)
  const suffix = key ? `-${key.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40)}` : ""
  return process.env.MAGPIE_CODEARTS_INVITE || join(process.env.MAGPIE_CONFIG_DIR || join(homedir(), ".config", "magpie"), `codearts-invites${suffix}.json`)
}

function loadLedger(cred, day) {
  try {
    const j = JSON.parse(readFileSync(ledgerFile(cred), "utf8"))
    if (j?.day === day && j?.done === true) return { day, done: true, code: j.code ?? "" }
  } catch {
    // 首次/损坏
  }
  return { day, done: false, code: "" }
}

function saveLedger(cred, state) {
  try {
    const path = ledgerFile(cred)
    mkdirSync(join(path, ".."), { recursive: true })
    const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
    try {
      writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 })
      renameSync(tmp, path)
    } catch (error) {
      try {
        unlinkSync(tmp)
      } catch {
        /* 临时文件可能没建起来 */
      }
      throw error
    }
  } catch {
    // 写失败下次重试
  }
}

function isInviteItem(it) {
  const type = String(it?.type ?? it?.campaignType ?? "").toUpperCase()
  return type.includes("INVITE") || type === "invite_user"
}

function codeFrom(data) {
  const url = String(data?.inviteUrl ?? "")
  const code = data?.inviteCode ?? (url.includes("code=") ? new URL(url).searchParams.get("code") : "")
  return String(code ?? "")
}

/** 跑一遍自动邀请；返回 {ok, message}，永不抛。 */
export async function runDailyInvite(cred, fetcher = globalThis.fetch, { timeoutMs = 15_000, auto = false } = {}) {
  const day = beijingDay()
  const ledger = loadLedger(cred, day)
  if (auto && ledger.done) return { ok: true, message: "今日已自动邀请" }
  try {
    const listed = await signedRequest(cred, "GET", DELIVERY_URL, undefined, { fetcher, timeoutMs })
    const items = listed.json?.data?.list ?? listed.json?.data ?? listed.json?.list ?? []
    const invite = Array.isArray(items) ? items.find(isInviteItem) : null
    if (!invite) return { ok: true, message: "当前没有邀请活动" }
    const campaignId = invite.campaignId ?? invite.id
    if (!campaignId) return { ok: false, message: "邀请活动缺少 campaignId" }
    const gen = await signedRequest(cred, "POST", GENERATE_URL, { campaignId, channel: CHANNEL }, { fetcher, timeoutMs })
    const code = codeFrom(gen.json?.data)
    if (!gen.ok || !code) return { ok: false, message: gen.error ?? "邀请码生成失败" }
    const confirm = await signedRequest(cred, "POST", `${CONFIRM_URL}?inviteCode=${encodeURIComponent(code)}`, undefined, { fetcher, timeoutMs })
    if (!confirm.ok) return { ok: false, message: confirm.error ?? "邀请确认失败" }
    saveLedger(cred, { day, done: true, code })
    return { ok: true, message: confirm.json?.message ?? "邀请成功" }
  } catch (error) {
    return { ok: false, message: String(error?.message ?? error) }
  }
}

export const __internal = { isInviteItem, codeFrom, ledgerFile }
