// src/officeace.mjs —— 华为云 OfficeAce（AgentArts / MaaS）provider 实现
//
// 同一华为云账号，三个域（互不混用，均实测）：
//   CLAW  https://agentarts.cn-southwest-2.myhuaweicloud.com  权限校验，MaaS appKey 在其后面
//   SUB   https://officeace.cn-southwest-2.huaweicloud-agentarts.com  订阅/积分（V11 签名）
//   MaaS  https://api.modelarts-maas.com  模型目录与聊天（Basic 认证）
import { readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { utf8, beijingDay } from "./util.mjs"
import { signRequestHuawei } from "./sign.mjs"
import { signV11 } from "./v11.mjs"

export const OA_PROVIDER = "officeace"
export const OA_MODELS_PATH = "/v2/models"
export const OA_CHAT_PATH = "/v2/chat/completions"
export const OA_CLAW_BASE = "https://agentarts.cn-southwest-2.myhuaweicloud.com"
export const OA_PERMISSION_PATH = "/v1/claw/client-permission-validate"
export const OA_SUBSCRIPTION_BASE = "https://officeace.cn-southwest-2.huaweicloud-agentarts.com"
export const OA_SUBSCRIPTION_PATH = "/v1/subscription"
export const OA_TOKEN_RATES_PATH = "/v1/subscription/token-rates"
export const OA_BONUS_CLAIM_PATH = "/v1/subscription/bonus/claim"
export const OA_MAAS_MARKET_BASE = "https://api.modelarts-maas.com"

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

/** 永远 404 的 id（实测），任何目录都不列。 */
export const OA_UNAVAILABLE_IDS = new Set(["deepseek-v4.1-flash-1017", "deepseek-v4.1-flash-bnt", "deepseek-v4-pro"])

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
  if (!res.ok) throw new Error(`OfficeAce 权限校验失败：HTTP ${res.status}`)
  const body = await res.json().catch(() => null)
  const info = body?.subscription?.model_info
  const auth = info?.model_auth_info
  return {
    model_app_key: typeof auth?.model_app_key === "string" ? auth.model_app_key : "",
    model_app_secret: typeof auth?.model_app_secret === "string" ? auth.model_app_secret : "",
    maas_base_url: typeof info?.model_api_url_base === "string" ? info.model_api_url_base : "",
  }
}

/** 给凭据补 MaaS 字段（每账号 6 小时一次，best effort）。 */
export async function withMaas(cred, fetcher = globalThis.fetch) {
  if (cred.model_app_key) return cred
  const identity = cred.session_id || cred.access_key_id
  const hit = maasCache.get(identity)
  if (hit && Date.now() - hit.at < 6 * 3600_000) return { ...cred, ...hit.info }
const info = await fetchMaasInfo(cred, fetcher).catch(() => null)
  if (!info?.model_app_key) return cred
  maasCache.set(identity, { at: Date.now(), info })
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

// ═══ MaaS：模型目录与聊天 ═════════════════════════════════════════

export const basicAuth = (cred) => "Basic " + Buffer.from(`${cred.model_app_key}:${cred.model_app_secret}`).toString("base64")

export const maasBase = (cred) => {
  const raw = String(cred.maas_base_url || "").trim().replace(/\/+$/, "")
  if (!raw) return OA_MAAS_MARKET_BASE
  return /^https?:\/\//i.test(raw) ? raw : `https://${raw}`
}

/** 读 MaaS 模型目录（catalog ∩ token-rates）。 */
export async function maasModels(cred, fetcher = globalThis.fetch) {
  const base = maasBase(cred)
  try {
const res = await fetcher(`${base}${OA_MODELS_PATH}`, {
      headers: { accept: "application/json", authorization: basicAuth(cred) },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!res.ok) return null
    const j = await res.json().catch(() => null)
    const rows = Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : []
    const out = {}
    for (const row of rows) {
      const id = typeof row === "string" ? row : row?.id
      if (typeof id !== "string" || !id) continue
      if (OA_UNAVAILABLE_IDS.has(id)) continue
      const def = OA_FALLBACK_MODELS[id]
      out[id] = {
        id,
        name: def?.name ?? (typeof row?.name === "string" ? row.name : id),
        context: def?.context ?? 1_000_000,
        output: def?.output ?? 128_000,
      }
    }
    return Object.keys(out).length ? out : null
  } catch {
    return null
  }
}

/** 一次 MaaS 聊天：Bearer → Basic，去 provider 前缀。 */
export async function maasChat(cred, bodyText, { url, signal, fetcher = globalThis.fetch } = {}) {
  const parsed = (() => {
    try {
      return JSON.parse(bodyText)
    } catch {
      return null
    }
  })()
  if (parsed && typeof parsed.model === "string") {
    parsed.model = parsed.model.replace(/^officeace\//, "")
    bodyText = JSON.stringify(parsed)
  }
  const target = url || `${maasBase(cred)}${OA_CHAT_PATH}`
return fetcher(target, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: basicAuth(cred) },
    body: bodyText,
    ...(signal ? { signal } : {}),
    redirect: "error",
  })
}
