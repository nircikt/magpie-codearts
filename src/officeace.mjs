// src/officeace.mjs —— 华为云 OfficeAce（AgentArts / MaaS）provider 实现
//
// 同一华为云账号，三个域（互不混用，均实测）：
//   CLAW  https://agentarts.cn-southwest-2.myhuaweicloud.com  权限校验，MaaS appKey 在其后面
//   SUB   https://officeace.cn-southwest-2.huaweicloud-agentarts.com  订阅/积分（V11 签名）
//   MaaS  https://api.modelarts-maas.com  模型目录与聊天（Basic 认证）
import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs"
import { homedir } from "node:os"
import { join, dirname } from "node:path"
import { utf8, beijingDay } from "./util.mjs"
import { signRequestHuawei } from "./sign.mjs"
import { signV11 } from "./v11.mjs"
import { OA_TOKEN_RATES_PATH, OA_NEVER_MODEL_IDS, isOaNeverModel, upstreamModelId } from "./internal.mjs"

export const OA_PROVIDER = "officeace"
export const OA_MODELS_PATH = "/v2/models"
export const OA_CHAT_PATH = "/v2/chat/completions"
export const OA_CLAW_BASE = "https://agentarts.cn-southwest-2.myhuaweicloud.com"
export const OA_PERMISSION_PATH = "/v1/claw/client-permission-validate"
export const OA_SUBSCRIPTION_BASE = "https://officeace.cn-southwest-2.huaweicloud-agentarts.com"
export const OA_SUBSCRIPTION_PATH = "/v1/subscription"
export const OA_BONUS_CLAIM_PATH = "/v1/subscription/bonus/claim"
export const OA_MAAS_MARKET_BASE = "https://api.modelarts-maas.com"

/**
 * 1.0.26：把上游非 2xx 的 code/message/msg 收进错误里，最多 300 字。
 * 旧版这里只抛 `HTTP ${res.status}`，withMaas 的 `.catch(() => null)` 又把原文吞掉，
 * loader 最终只给 `502 {"error":{"message":"unused"}}`，4xx 排障只能抓包。
 * 凭据/令牌只留后 4 位；响应体最多读 8 KiB，避免大 HTML 反噬。
 */
async function failureMessage(prefix, res) {
  let detail = ""
  try {
    const raw = await res.text()
    if (typeof raw === "string") {
      const sliced = raw.slice(0, 8 * 1024)
      try {
        const body = JSON.parse(sliced)
        const code = body?.code ?? body?.error_code ?? body?.error?.code ?? ""
        const msg = body?.message ?? body?.msg ?? body?.desc ?? body?.error?.message ?? ""
        detail = [code, msg].filter(Boolean).join(" ")
      } catch {
        detail = sliced.replace(/\s+/g, " ").trim()
      }
    }
  } catch {}
  detail = detail.replace(/(?:[A-Za-z0-9_-]{24,})/g, (s) => `***${s.slice(-4)}`)
  const full = `${prefix}：HTTP ${res.status}${detail ? ` ${detail}` : ""}`
  return full.length > 300 ? `${full.slice(0, 297)}…` : full
}

/** 登录前就展示的模型（catalog ∩ rates 的实测集）。 */
export const OA_FALLBACK_MODELS = {
  "glm-5.3": { name: "GLM-5.3", context: 1_000_000, output: 128_000 },
  "glm-5.3-flash": { name: "GLM-5.3-Flash", context: 1_000_000, output: 128_000 },
  "glm-5.2": { name: "GLM-5.2", context: 1_000_000, output: 128_000 },
  "glm-5.1": { name: "GLM-5.1", context: 1_000_000, output: 128_000 },
  "deepseek-v4.1-flash": { name: "DeepSeek-V4.1-Flash", context: 1_000_000, output: 128_000 },
  "deepseek-v4-flash-0731": { name: "DeepSeek-V4-Flash-0731", context: 1_000_000, output: 128_000 },
  "kimi-k3": { name: "Kimi-K3", context: 1_000_000, output: 128_000 },
  "kimi-k3.1-pro-highspeed": { name: "Kimi-K3.1-Pro-HighSpeed", context: 1_000_000, output: 128_000 },
  "openpangu-2.1-pro": { name: "openPangu-2.1-Pro", context: 1_000_000, output: 128_000 },
}

/** 永远 404 的 id（实测），任何目录都不列。与 internal.mjs 的 OA_NEVER_MODEL_IDS 同集，
 *  以 internal.mjs 为准，这里只是沿用旧导出名。 */
export const OA_UNAVAILABLE_IDS = OA_NEVER_MODEL_IDS

// ═══ OfficeAce 内部计费通道（倍率表）══════════════════════════════
// 上一次成功读到的倍率表（模块级）：读失败时保留上一份好表。
// 空表会让 /v2/models 注册表的 26 条（19 条实测不可调）全回到用户面前。
let oaRatesLastGood = null

/** 日志通道（宿主可注入；默认静默，与 makeLogger 同语义）。 */
let oaLog = () => {}
export function setOaLogger(fn) {
  if (typeof fn === "function") oaLog = fn
}

/** 清掉模块级倍率表（测试隔离用）。 */
export function resetOaRatesCache() {
  oaRatesLastGood = null
}

const TIMEOUT_MS = 30_000

// ═══ 凭据（与 codearts 同形 + MaaS 字段）══════════════════════════

/** 读 OfficeAce 账号记录：access JSON 或平铺字段都认。 */
export function officeAceCredentialOf(auth) {
  if (!auth) return null
  let raw = null
  if (typeof auth.access === "string") {
    try {
      raw = JSON.parse(auth.access)
    } catch {
      raw = null
    }
  } else if (auth.access && typeof auth.access === "object") {
    raw = auth.access
  }
  const flat = raw && typeof raw === "object" ? raw : auth
  const pick = (...vs) => {
    for (const v of vs) if (typeof v === "string" && v.trim()) return v.trim()
    return ""
  }
  const access = pick(flat.access_key_id, flat.access)
  const secret = pick(flat.secret_access_key, flat.secret)
  const securityToken = pick(flat.security_token, flat.securityToken)
  if (!access || !secret || !securityToken) return null
  return {
    access_key_id: access,
    secret_access_key: secret,
    security_token: securityToken,
    expires_at: pick(flat.expires_at, flat.expiresAt),
    refresh_token: pick(auth.refresh, flat.refresh_token, flat.refreshToken),
    code_verifier: pick(flat.code_verifier, flat.codeVerifier),
    dpop_private_key_jwk: flat.dpop_private_key_jwk ?? flat.dpopPrivateJwk ?? null,
    session_id: pick(flat.session_id),
    model_app_key: pick(flat.model_app_key, flat.modelAppKey),
    model_app_secret: pick(flat.model_app_secret, flat.modelAppSecret),
    maas_base_url: pick(flat.maas_base_url, flat.maasBaseUrl),
  }
}

/** magpie 账号记录（OfficeAce 旧包形状，两个包都能读）。 */
export function officeAceRecordOf(cred) {
  return {
    type: "oauth",
    access: JSON.stringify({
      access_key_id: cred.access_key_id,
      secret_access_key: cred.secret_access_key,
      security_token: cred.security_token,
      expires_at: cred.expires_at,
      refresh_token: cred.refresh_token,
      code_verifier: cred.code_verifier,
      dpop_private_key_jwk: cred.dpop_private_key_jwk,
      session_id: cred.session_id,
      model_app_key: cred.model_app_key,
      model_app_secret: cred.model_app_secret,
      maas_base_url: cred.maas_base_url,
    }),
    refresh: String(cred.refresh_token ?? ""),
    expires: Date.parse(String(cred.expires_at ?? "")) || Date.now() + 3600_000,
  }
}

// ═══ MaaS 凭据：CLAW 权限校验 ════════════════════════════════════

const maasCache = new Map() // identity -> { at, info }

/** 读 CLAW 权限校验里的 MaaS Basic 凭据与基址（SDK-HMAC 签名）。 */
export async function fetchMaasInfo(cred, fetcher = globalThis.fetch) {
  const url = `${OA_CLAW_BASE}${OA_PERMISSION_PATH}`
  const signed = await signRequestHuawei(
    cred.access_key_id,
    cred.secret_access_key,
    cred.security_token,
    "GET",
    url,
    new Uint8Array(),
    { "content-type": "application/json" },
  )
  const headers = new Headers()
  signed.forEach((v, k) => {
    if (k !== "host") headers.set(k, v)
  })
const res = await fetcher(url, { method: "GET", headers, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (!res.ok) throw new Error(await failureMessage("OfficeAce 权限校验失败", res))
  const body = await res.json().catch(() => null)
  const info = body?.subscription?.model_info
  const auth = info?.model_auth_info
  return {
    model_app_key: typeof auth?.model_app_key === "string" ? auth.model_app_key : "",
    model_app_secret: typeof auth?.model_app_secret === "string" ? auth.model_app_secret : "",
    maas_api_key: typeof auth?.maas_api_key === "string" ? auth.maas_api_key : "",
    maas_base_url: typeof info?.model_api_url_base === "string" ? info.model_api_url_base : "",
  }
}

/**
 * 「接入模型」：POST /v1/claw/client-subscription（x-subscription-type: v2）。
 * 这是 OfficeAce 客户端「模型 → 接入模型」背后让密钥在网关生效的那一步；
 * 权限接口没下发 model_info、或 Basic 对被网关拒（APIG.1009）时补一次。
 */
export async function subscribeMaas(cred, fetcher = globalThis.fetch) {
  const url = `${OA_CLAW_BASE}/v1/claw/client-subscription`
  const payload = utf8("{}")
  const signed = await signRequestHuawei(
    cred.access_key_id,
    cred.secret_access_key,
    cred.security_token,
    "POST",
    url,
    payload,
    { "content-type": "application/json;charset=utf8", "x-subscription-type": "v2" },
  )
  const headers = new Headers()
  signed.forEach((v, k) => {
    if (k !== "host") headers.set(k, v)
  })
  const res = await fetcher(url, { method: "POST", headers, body: payload, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (!res.ok) throw new Error(await failureMessage("OfficeAce 接入模型失败", res))
  const body = await res.json().catch(() => null)
  const info = body?.model_info ?? body?.subscription?.model_info
  const auth = info?.model_auth_info
  return {
    model_app_key: typeof auth?.model_app_key === "string" ? auth.model_app_key : "",
    model_app_secret: typeof auth?.model_app_secret === "string" ? auth.model_app_secret : "",
    maas_api_key: typeof auth?.maas_api_key === "string" ? auth.maas_api_key : "",
    maas_base_url: typeof info?.model_api_url_base === "string" ? info.model_api_url_base : "",
  }
}

/** Basic 对子指纹：续期后指纹没变 ⇒ 重发注定同一个拒绝（上游 PR #1246 语义）。 */
export const basicFingerprint = (cred) =>
  `${cred?.model_app_key ?? ""}:${cred?.model_app_secret ?? ""}:${maasBase(cred ?? {})}`

// MaaS 凭据落盘缓存：magpie 每请求冷启动插件宿主，内存 Map 跨实例不共享，
// 不落盘就等于每次 OA 请求都白跑一次 CLAW 往返。
function maasCacheFile() {
  return join(process.env.MAGPIE_CACHE_DIR || join(homedir(), ".cache", "magpie"), "codearts-maas.json")
}
function readMaasDisk(key) {
  try {
    const all = JSON.parse(readFileSync(maasCacheFile(), "utf8"))
    const hit = all?.[key]
    if (hit && hit.info?.model_app_key && Date.now() - Number(hit.at ?? 0) < 6 * 3600_000) return hit.info
  } catch {
    // 没有缓存就读云端
  }
  return null
}
function writeMaasDisk(key, info) {
  try {
    const file = maasCacheFile()
    mkdirSync(dirname(file), { recursive: true })
    let all = {}
    try {
      all = JSON.parse(readFileSync(file, "utf8")) ?? {}
    } catch {
      all = {}
    }
    all[key] = { at: Date.now(), info }
    const tmp = `${file}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 })
    renameSync(tmp, file)
  } catch {
    // 写不进去只是下次多问一遍云端
  }
}

/** 给凭据补 MaaS 字段（每账号 6 小时一次，best effort；force 跳过缓存）。 */
export async function withMaas(cred, fetcher = globalThis.fetch, { force = false } = {}) {
  if (cred.model_app_key && !force) return cred
  const identity = cred.session_id || cred.access_key_id
  // 落盘键也用稳定键：ak 每次续期轮换���按 ak 键会让续期后缓存全 miss、白跑 CLAW
  const diskKey = String(identity)
  if (!force) {
    const hit = maasCache.get(identity)
    if (hit && Date.now() - hit.at < 6 * 3600_000) return { ...cred, ...hit.info }
    const disk = readMaasDisk(diskKey)
    if (disk) {
      maasCache.set(identity, { at: Date.now(), info: disk })
      return { ...cred, ...disk }
    }
  }
  let info = await fetchMaasInfo(cred, fetcher).catch(() => null)
  if (!info?.model_app_key) info = await subscribeMaas(cred, fetcher).catch(() => null)
  if (!info?.model_app_key) return cred
  maasCache.set(identity, { at: Date.now(), info })
  writeMaasDisk(diskKey, info)
  return { ...cred, ...info }
}

// ═══ 订阅（V11 签名）：积分与奖励领取 ═════════════════════════════

/** 一次 V11 签名请求。 */
async function v11Request(cred, url, method = "GET", body, fetcher = globalThis.fetch) {
  const headers = signV11(url, cred, method, body)
const res = await fetcher(url, {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const text = await res.text().catch(() => "")
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = null
  }
  return { ok: res.ok, status: res.status, text, json }
}

/** 订阅读数（积分窗口）→ magpie usage 形状。 */
export async function officeAceUsage(cred, fetcher = globalThis.fetch) {
const r = await v11Request(cred, `${OA_SUBSCRIPTION_BASE}${OA_SUBSCRIPTION_PATH}`, "GET", undefined, fetcher)
  if (!r.ok || !r.json) {
    return { error: `OfficeAce 订阅读取失败：HTTP ${r.status}`, windows: [], signIn: r.status === 401 || r.status === 403 ? "expired" : "kept" }
  }
  const sub = r.json?.data ?? r.json?.subscription ?? r.json
  const windows = []
  const push = (name, used, amount, limit, unit = "积分", extra) => {
    if (!Number.isFinite(amount)) return
    windows.push({
      name,
...(Number.isFinite(used) ? { used: Math.max(0, Math.min(100, used)) } : {}),
      amount,
      ...(Number.isFinite(limit) && limit > 0 ? { limit } : {}),
      unit,
      ...(extra ?? {}),
      display: `剩余 ${amount}${limit ? ` / ${limit}` : ""}`,
    })
  }
  const total = Number(sub?.total ?? sub?.credit ?? sub?.balance)
  const usedPct = Number(sub?.usedPercent ?? sub?.used_percent)
  if (Number.isFinite(total)) push("积分", usedPct, total, Number(sub?.limit ?? sub?.totalCredit))
  const buckets = Array.isArray(sub?.buckets) ? sub.buckets : Array.isArray(sub?.creditBuckets) ? sub.creditBuckets : []
  for (const b of buckets) {
    const amount = Number(b?.remaining ?? b?.balance ?? b?.left)
    if (!Number.isFinite(amount)) continue
    push(String(b?.name ?? b?.type ?? "积分池"), Number(b?.usedPercent), amount, Number(b?.total ?? b?.limit))
  }
  // 厂商实际形状：skus[].quotas[]（功能次数）与 bonus_skus[]（积分/奖励）
  const quotas = (Array.isArray(sub?.skus) ? sub.skus : []).flatMap((s) =>
    (Array.isArray(s?.quotas) ? s.quotas : []).map((q) => ({ ...q, skuName: s?.sku_name })),
  )
  for (const q of quotas) {
    const limit = Number(q?.sku_value ?? q?.total)
const used = Number(q?.current_value)
    if (!Number.isFinite(limit)) continue
    const date = String(q?.expired_time ?? "").slice(0, 10)
    const key = String(q?.sku_attr_code ?? "quota")
    // 名字里只放额度键（中文名由 index.mjs 的 OA_WINDOW_LABELS 映射），
    // 到期日走 resetsAt 字段——拼进 name 会挤掉卡片右侧的数字。
    const untilMs = date ? Date.parse(`${date}T00:00:00+08:00`) : NaN
    push(key,
limit > 0 && Number.isFinite(used) ? (used / limit) * 100 : undefined, Math.max(0, limit - (Number.isFinite(used) ? used : 0)), limit, "次",
      Number.isFinite(untilMs) ? { resetsAt: untilMs } : undefined)
  }
  for (const b of Array.isArray(sub?.bonus_skus) ? sub.bonus_skus : []) {
    const points = Number(b?.points)
    const current = Number(b?.current_value ?? 0)
    if (!Number.isFinite(points)) continue
    const left = Math.max(0, points - current)
    if (left <= 0) continue // 领完了就不占卡片位置
    push(`${b?.activity_name ?? "奖励"}（${b?.status === "SUBSCRIBED" ? "已订阅" : "未领"}）`,
      0, left, points, "积分")
  }
  // 订阅接口同时带 MaaS 凭据（比 CLAW 更可靠），交给调用方写回
  const mi = Array.isArray(sub?.model_infos) ? sub.model_infos[0] : null
  const maas = mi?.model_auth_info
    ? {
        model_app_key: String(mi.model_auth_info.model_app_key ?? ""),
        model_app_secret: String(mi.model_auth_info.model_app_secret ?? ""),
        maas_base_url: String(mi.model_api_url_base ?? ""),
      }
    : null
  return {
    plan: sub?.subscribe_status === "SUBSCRIBED" ? "OfficeAce 体验版" : "OfficeAce",
    ...(Number.isFinite(total) ? { balance: `${total} 积分` } : {}),
    windows,
    signIn: "kept",
    ...(maas ? { maas } : {}),
  }
}

/** 每日奖励领取（bonus/claim）。 */
export async function officeAceBonusClaim(cred, fetcher = globalThis.fetch) {
const r = await v11Request(cred, `${OA_SUBSCRIPTION_BASE}${OA_BONUS_CLAIM_PATH}`, "POST", "{}", fetcher)
  if (!r.ok) {
    const code = String(r.json?.code ?? r.json?.error_code ?? r.status)
    return { ok: false, code, message: r.json?.message ?? r.json?.error_msg ?? `HTTP ${r.status}` }
  }
  return { ok: true, data: r.json }
}

/**
 * `GET {SUB}/v1/model-token-rates` —— OfficeAce 内部计费通道：真正可计费的模型清单。
 *
 * /v2/models 只是注册表（实测 26 条，多数对话回 `404 ModelArts.81009 Invalid model`）；
 * 订阅域的倍率表才是可计费白名单（实测 9 条）。用与 /v1/subscription 相同的 V11 签名读取。
 * 解析失败返回 `null`（调用方回退上一份好表），并记日志。
 *
 * 返回规范化列表 `[{ id, name, rate, reasoning?, context?, output? }]`：
 * - `id`：上游真实模型 id（`model_name` 尾部换行 trim 后；也是白名单匹配键）；
 * - `name`：显示名（与 id 同源，trim 后）；
 * - `rate`：账号消耗系数（`cost_coefficient`），倍率表没有的行不入表；
 * - `reasoning`/`context`/`output`：上游行若带则带上（可选）。
 */
export async function fetchOaTokenRates(cred, fetcher = globalThis.fetch) {
  try {
    const r = await v11Request(cred, `${OA_SUBSCRIPTION_BASE}${OA_TOKEN_RATES_PATH}`, "GET", undefined, fetcher)
    if (!r.ok || !r.json) {
      oaLog("warn", `OfficeAce 倍率表读取失败（HTTP ${r.status}），回退上一份好表`)
      return null
    }
    const rows = Array.isArray(r.json)
      ? r.json
      : Array.isArray(r.json?.models) ? r.json.models
      : Array.isArray(r.json?.data) ? r.json.data
      : Array.isArray(r.json?.rates) ? r.json.rates
      : []
    const list = []
    for (const row of rows) {
      // 厂商的 `model_name` 带尾部换行（"kimi-k3\n"），必须 trim
      const raw = row?.model_name ?? row?.modelName ?? row?.model ?? row?.name
      const name = typeof raw === "string" ? raw.trim() : ""
      if (!name) continue
      const rate = Number(row?.cost_coefficient ?? row?.costCoefficient ?? row?.rate)
      if (!Number.isFinite(rate)) continue
      const entry = { id: name, name, rate }
      const reasoning = row?.reasoning
      if (typeof reasoning === "boolean") entry.reasoning = reasoning
      const context = Number(row?.context ?? row?.context_length)
      if (Number.isFinite(context)) entry.context = context
      const output = Number(row?.output ?? row?.max_output)
      if (Number.isFinite(output)) entry.output = output
      list.push(entry)
    }
    if (!list.length) {
      oaLog("warn", "OfficeAce 倍率表解析为空，回退上一份好表")
      return null
    }
    oaRatesLastGood = list
    return list
  } catch (e) {
    oaLog("warn", `OfficeAce 倍率表读取异常，回退上一份好表：${e?.message ?? e}`)
    return null
  }
}

// ═══ MaaS：模型目录与聊天 ═════════════════════════════════════════

export const basicAuth = (cred) => "Basic " + Buffer.from(`${cred.model_app_key}:${cred.model_app_secret}`).toString("base64")

export const maasBase = (cred) => {
  const raw = String(cred.maas_base_url || "").trim().replace(/\/+$/, "")
  if (!raw) return OA_MAAS_MARKET_BASE
  return /^https?:\/\//i.test(raw) ? raw : `https://${raw}`
}

/**
 * 从 `/v2/models` 注册表（或静态 `OA_FALLBACK_MODELS`）里裁出可计费模型：
 * - 优先用 rates 表的 id 白名单（本次读不到时用模块级上一份好表）；
 * - 永远剔除 `OA_NEVER_MODEL_IDS`（实测必 404 的三个 id，任何目录都不列）；
 * - 名称带账号倍率（`GLM-5.3 · x0.18`）；`model_name` 尾部换行 trim；
 * - 倍率表从未读成功时退化为实测可调用的静态集，绝不返回空表把不可调 id 放回用户面前。
 *
 * 返回 `{ [id]: { id, name, context, output, rate? } }`。
 */
export function filterBillableModels(rows, rates = null) {
  const fresh = Array.isArray(rates) && rates.length ? rates : null
  if (fresh) oaRatesLastGood = fresh
  const table = fresh ?? oaRatesLastGood
  const whiteIds = table ? new Set(table.map((r) => r.id)) : new Set(Object.keys(OA_FALLBACK_MODELS))
  const source = Array.isArray(rows) && rows.length
    ? rows
    : Object.entries(OA_FALLBACK_MODELS).map(([id, def]) => ({ id, name: def.name }))
  const out = {}
  for (const row of source) {
    const raw = typeof row === "string" ? row : row?.id
    if (typeof raw !== "string" || !raw) continue
    const id = upstreamModelId(raw)
    if (isOaNeverModel(id)) continue
    if (!whiteIds.has(id)) continue
    const def = OA_FALLBACK_MODELS[id]
    const baseName = typeof row?.name === "string" && row.name.trim() ? row.name.trim() : (def?.name ?? id)
    const rate = table?.find((r) => r.id === id)?.rate
    out[id] = {
      id,
      name: rate !== undefined && rate !== 1 ? `${baseName} · x${rate}` : baseName,
      context: def?.context ?? 1_000_000,
      output: def?.output ?? 128_000,
      ...(Number.isFinite(rate) ? { rate } : {}),
    }
  }
  return out
}

/** OfficeAce 模型 → magpie model 条目（复用本仓库 `toModelEntry` 的形状）。
 *  OfficeAce 的 id 可能带 `officeace/` 前缀，provider 层剥掉后再构造。 */
export function oaModelEntry(def) {
  const upstream = upstreamModelId(String(def?.id ?? ""))
  const ctx = Number(def?.context)
  const out = Number(def?.output)
  return {
    id: upstream,
    name: String(def?.name ?? upstream),
    api: { id: upstream, url: "", npm: "@ai-sdk/openai-compatible" },
    status: "active",
    limit: { context: Number.isFinite(ctx) ? ctx : 1_000_000, output: Number.isFinite(out) ? out : 128_000 },
    free: def?.free === true,
    tool_call: true,
    toolcall: true,
    reasoning: true,
    attachment: false,
    modalities: { input: ["text"], output: ["text"] },
    capabilities: {
      temperature: true,
      reasoning: true,
      toolcall: true,
      attachment: false,
      input: { text: true, image: false, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    ...(Number.isFinite(def?.rate) ? { rate: def.rate } : {}),
  }
}

/**
 * 读 MaaS 模型目录：注册表 ∩ 计费倍率表，永不列必 404 的 id。
 *
 * 能读到 rates 时用可计费清单；读不到时回退现有静态表并保留上一份好表
 * （模块级 `oaRatesLastGood`），空表会把不可调 id 放回用户面前。
 */
export async function maasModels(cred, fetcher = globalThis.fetch) {
  const base = maasBase(cred)
  let rows = []
  try {
    const res = await fetcher(`${base}${OA_MODELS_PATH}`, {
      headers: { accept: "application/json", authorization: basicAuth(cred) },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (res.ok) {
      const j = await res.json().catch(() => null)
      rows = Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : []
    }
  } catch {
    // 注册表读不到不算登录失效：回退静态表
  }
  const rates = await fetchOaTokenRates(cred, fetcher).catch(() => null)
  const billable = filterBillableModels(rows, rates)
  if (Object.keys(billable).length) return billable
  // 注册表零交集或读不到：回退实测静态表（只剔必 404，不再受倍率表约束）
  const fallback = {}
  for (const [id, def] of Object.entries(OA_FALLBACK_MODELS)) {
    if (isOaNeverModel(id)) continue
    fallback[id] = { id, name: def.name, context: def.context, output: def.output }
  }
  return fallback
}

/** 一次 MaaS 聊天：Bearer → Basic，去 provider 前缀。
 *
 * 错误分类铁律（上游 issue #59 / PR #1246 实测）：
 * - `APIG.1009 AppKey or AppSecret is invalid` 是**模型密钥**被拒，与 OAuth/STS 登录态无关。
 *   裸 401 透传会让 magpie 把整个 CodeArts 账号标成「已退出登录」——跨产品误伤。
 *   这里一律转 403 + `X-Magpie-Sign-In: kept`，并先「续期一次再重发」：
 *   华为在续期/接入时会换发 Basic 对子，指纹变了重发才有意义，没变重发注定同一个拒绝。
 * - 200 + JSON 错误信封也要归一，不能当正文透传。
 */
export async function maasChat(cred, bodyText, { url, signal, fetcher = globalThis.fetch, renew, callerStream = true } = {}) {
  const parsed = (() => {
    try {
      return JSON.parse(bodyText)
    } catch {
      return null
    }
  })()
  if (parsed && typeof parsed.model === "string") {
    parsed.model = parsed.model.replace(/^officeace\//, "").replace(/^codearts\/officeace-/, "")
    bodyText = JSON.stringify(parsed)
  }
  const target = url || `${maasBase(cred)}${OA_CHAT_PATH}`
  // 注意：必须用参数 c 的 Basic 对子与基址 —— 续期换发后重发若仍带旧对子，
  // 注定同一个 APIG.1009 拒绝（原来闭包写死 cred，renew 重试等于白重试）。
  const call = (c, u = target) =>
    fetcher(u, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: basicAuth(c),
        // 网关按 UA 判第三方客户端；node/undici 默认 UA 会吃 403 TM.00000001
        "user-agent": OA_UA,
      },
      body: bodyText,
      ...(signal ? { signal } : {}),
      redirect: "error",
    })

  let res = await call(cred)
  if (!res.ok) {
    const text = await res.clone().text().catch(() => "")
    const basicRejected = res.status === 401 || /APIG\.1009|AppKey or AppSecret/i.test(text)
    if (basicRejected && typeof renew === "function") {
      const before = basicFingerprint(cred)
      const renewed = await renew().catch(() => undefined)
      if (renewed?.model_app_key && basicFingerprint(renewed) !== before) {
        const retry = await call(renewed, `${maasBase(renewed)}${OA_CHAT_PATH}`)
        if (retry.ok) return finishMaas(retry, callerStream, parsed?.model)
        res = retry
      }
    }
    return maasErrorResponse(res, await res.text().catch(() => ""))
  }
  return finishMaas(res, callerStream, parsed?.model)
}

const OA_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

/** 200 也可能是 JSON 错误信封；非流式调用方拿到 SSE 时折成 chat.completion。 */
async function finishMaas(res, callerStream, model) {
  const ct = res.headers.get("content-type") ?? ""
  if (ct.includes("event-stream")) {
    if (callerStream) return res
    const { parseSse, foldAnswer } = await import("./chat.mjs")
    const folded = foldAnswer(parseSse(await res.text()), model)
    const m = folded.choices?.[0]?.message
    // 200 但零正文零工具：不能当正常空回答透传（宿主只会显示 empty reply）
    if (!m?.content && !m?.tool_calls?.length) {
      return maasErrorResponse(res, "OfficeAce 200 但空回复（无正文、无工具调用）")
    }
    return Response.json(folded)
  }
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = null
  }
  const envelope = json?.error ?? (json?.error_code ? json : null)
  if (envelope) return maasErrorResponse(res, text)
  return new Response(text, { status: res.status, headers: { "content-type": ct || "application/json" } })
}

/** MaaS 错误 → 带 kept 的响应（模型密钥问题绝不标账号失效）。 */
function maasErrorResponse(res, text) {
  const basicRejected = /APIG\.1009|AppKey or AppSecret/i.test(text)
  const status = basicRejected ? 403 : res.status === 401 || res.status === 403 ? 403 : res.status >= 400 ? res.status : 502
  const hint = basicRejected
    ? "OfficeAce 模型密钥（AppKey）被网关拒绝，这不是 CodeArts 登录失效。已尝试续期换发密钥；仍被拒时请在 OfficeAce 客户端「模型 → 接入模型」重新接入一次。"
    : `OfficeAce（华为 MaaS）返回 HTTP ${res.status}`
  return Response.json(
    { error: { message: `${hint} ${text.slice(0, 200)}`, type: "provider_error", provider_status: res.status } },
    { status, headers: { "X-Magpie-Sign-In": "kept", ...(res.headers.get("retry-after") ? { "Retry-After": res.headers.get("retry-after") } : {}) } },
  )
}
