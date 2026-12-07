// magpie / OpenCode provider plugin for Huawei Cloud CodeArts — 自研独立实现
//
// 功能：华为云 OAuth 登录（PKCE + DPoP + STS）、签名聊天转发（请求改写 +
// SSE 直通/折算）、模型目录、积分用量。
//
// 协议事实（端点 / 签名算法 / 凭据字段）来自厂商协议本身；代码为本仓库
// 自研实现，不依赖上游插件。

import { credentialOf, credentialFromTokenResponse, refreshCredential, accountIdentityOf, persistCredential, sessionIdsOf } from "./src/auth.mjs"
import { readUsage, clearUsageCache } from "./src/usage.mjs"
import { runDailyCheckin } from "./src/checkin.mjs"
import { CHAT_API_BASE, claimBenefit, benefitBalance } from "./src/api.mjs"
import { FREE_MODELS } from "./src/models.mjs"
import { beijingDay } from "./src/util.mjs"
import { readBuiltinModels } from "./src/api.mjs"
import { reshapeChatBody, sendChat } from "./src/chat.mjs"
import { staticModels, toModelEntry, CATALOG } from "./src/models.mjs"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { startOAuthFlow, STATIONS } from "./src/oauth.mjs"
import { makeLogger } from "./src/util.mjs"
import {
  OA_PROVIDER, OA_FALLBACK_MODELS, officeAceCredentialOf, officeAceRecordOf,
  withMaas, officeAceUsage, officeAceBonusClaim, maasModels, maasChat, maasBase,
} from "./src/officeace.mjs"
import { OA_ICON } from "./src/officeace-icon.mjs"

export const PROVIDER = "codearts"
export const PROVIDER_NAME = "CodeArts"

const NPM = "@ai-sdk/openai-compatible"
const ICON = "data:image/png;base64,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"
const REFRESH_LEAD_MS = 5 * 60_000

// 合并卡片：OfficeAce 的 MaaS 凭据从 codearts 账号记录里读；
// 旧账号没写进去时回退读本机 magpie 的 officeace 槽（只读）。
function readLegacyOaCredential() {
  try {
    const p = join(process.env.MAGPIE_CONFIG_DIR || join(homedir(), ".config", "magpie"), "plugin-auth.json")
    const j = JSON.parse(readFileSync(p, "utf8"))
    const key = Object.keys(j).find((k) => k === "officeace" || k.startsWith("officeace#"))
    return key ? officeAceCredentialOf(j[key]) : null
  } catch {
    return null
  }
}

function oaModelsInto(target) {
  for (const [id, def] of Object.entries(OA_FALLBACK_MODELS)) {
    const key = `officeace-${id}`
    if (!target[key]) {
      target[key] = toModelEntry({ ...def, id: key, name: `OfficeAce · ${def.name}`, free: false })
    }
  }
  return target
}

/**
 * 从 magpie 账号记录取凭据：
 * - oauth：`access` 是登录时写入的凭据 JSON；
 * - api（粘贴）：`key` 直接是凭据 JSON（兼容嵌套 {access: "…"} 的旧导出）。
 */
function credentialOfAny(auth) {
  const direct = credentialOf(auth)
  if (direct) return direct
  const raw = typeof auth?.key === "string" ? auth.key.trim() : ""
  if (!raw) return null
  let parsed = null
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object") return null
  if (typeof parsed.access === "string") return credentialOf({ type: "oauth", access: parsed.access })
  return credentialOf({ type: "oauth", access: JSON.stringify(parsed) })
}

function expiresMsOf(cred) {
  const ms = Date.parse(String(cred?.expires_at ?? ""))
  return Number.isFinite(ms) ? ms : 0
}

/** 凭据 → magpie 账号记录。 */
function recordOf(cred) {
  const identity = accountIdentityOf(cred)
  return {
    type: "oauth",
    access: JSON.stringify(cred),
    refresh: String(cred?.refresh_token ?? ""),
    expires: expiresMsOf(cred) || Date.now() + 3600_000,
    ...(identity.id ? { accountId: identity.id } : {}),
    ...(identity.name ? { name: identity.name } : {}),
  }
}

export const CodeArtsPlugin = async ({ client, magpie } = {}) => {
  const log = makeLogger(client, PROVIDER)
  // 免费额度：每天领取一次（失败 1 小时后重试）；领取状态按业务日
  const benefitState = { day: "", claimedAt: 0 }
  const ensureBenefit = async (cred) => {
    const day = beijingDay()
    if (benefitState.day === day && Date.now() - benefitState.claimedAt < 3600_000) return benefitState
    const result = await claimBenefit(cred)
    benefitState.day = day
    benefitState.claimedAt = Date.now()
    benefitState.ok = result.ok
    if (!result.ok) log("info", `CodeArts benefit 领取未成功：${result.code} ${result.message}`)
    return benefitState
  }
  const isBenefitModel = (model) => FREE_MODELS.has(String(model ?? "").replace(/^codearts\//, ""))
  const option = (key) => {
    try {
      return magpie?.option?.(PROVIDER, key)
    } catch {
      return undefined
    }
  }

  return {
    // ═══ ① provider 表 ═══════════════════════════════════════
    config(config) {
      config.provider ??= {}
      config.provider[PROVIDER] = {
        name: PROVIDER_NAME,
        icon: ICON,
        npm: NPM,
        api: "",
        models: oaModelsInto(staticModels()),
      }
    },

    // ═══ ② 登录 + 请求接管 + 额度 ═════════════════════════════
    auth: {
      provider: PROVIDER,
      maxConcurrency: 3,
      options: [
        {
          key: "thinking",
          label: "默认开启思考",
          description: "（默认关）打开后请求里没写 reasoning_effort 时注入 thinking: enabled；思考 token 计入输出、会多花积分。",
          default: false,
        },
      ],
      refreshLead: REFRESH_LEAD_MS,

      methods: [
        {
          type: "oauth",
          label: "华为云浏览器登录",
          async authorize() {
            const flow = await startOAuthFlow({ station: STATIONS.mainland, timeoutMs: 600_000 })
            return {
              url: flow.loginUrl,
              instructions:
                "浏览器里用华为云账号完成授权，完成后自动回到 Magpie（授权链接 10 分钟内有效）。",
              method: "auto",
              async callback() {
                try {
                  const outcome = await (flow.result ?? flow.done)
                  const { token, keyPair, codeVerifier } = outcome
                  const cred = credentialFromTokenResponse(token, codeVerifier, keyPair)
                  const identity = accountIdentityOf(cred)
                  clearUsageCache()
                  return {
                    type: "success",
                    access: JSON.stringify(cred),
                    refresh: String(cred.refresh_token ?? ""),
                    expires: expiresMsOf(cred) || Date.now() + 3600_000,
                    accountId: identity.id || undefined,
                    ...(identity.id ? { uid: identity.id } : {}),
                  }
                } catch (e) {
                  return { type: "failed", error: `CodeArts 登录未完成：${e?.message ?? e}` }
                }
              },
            }
          },
        },
        {
          type: "api",
          label: "粘贴凭据 JSON",
          placeholder: '{"access_key_id":"…","secret_access_key":"…","security_token":"…"}',
        },
      ],

      async loader(getAuth) {
        return {
          baseURL: CHAT_API_BASE,
          apiKey: "codearts",
          async fetch(input, init = {}) {
            const auth = await getAuth()
            let cred = credentialOfAny(auth)
            if (!cred) {
              return Response.json({ error: { message: "CodeArts 未登录：先完成华为云登录或粘贴凭据" } }, { status: 401, headers: { "X-Magpie-Sign-In": "expired" } })
            }

            const req = input instanceof Request ? input : null
            let bodyText = init?.body
            if (bodyText === undefined && req) bodyText = await req.clone().text()
            let parsed = null
            try {
              parsed = typeof bodyText === "string" ? JSON.parse(bodyText) : null
            } catch {
              parsed = null
            }
            const callerStream = parsed?.stream === true

            // 合并卡片路由：officeace- 前缀的模型走 MaaS 后端（同一账号凭据）
            if (typeof parsed?.model === "string" && parsed.model.startsWith("officeace-")) {
              const modelId = parsed.model.slice("officeace-".length)
              parsed.model = modelId
              const oaCred0 = officeAceCredentialOf(auth) ?? readLegacyOaCredential()
              const oaCred = oaCred0 ? await withMaas(oaCred0) : null
              if (!oaCred?.model_app_key) {
                return Response.json({ error: { message: "OfficeAce 未登录或未开通 MaaS：请到 CodeArts 卡片重新登录", type: "provider_error" } }, { status: 403 })
              }
              const target = (req?.url ?? (typeof input === "string" ? input : String(input ?? ""))) || `${maasBase(oaCred)}/v2/chat/completions`
              let oaRes = await maasChat(oaCred, JSON.stringify(parsed), { url: target, signal: init?.signal ?? req?.signal })
              if (!oaRes.ok) {
                try {
                  const next = await withMaas(await refreshCredential(oaCred))
                  if (next.model_app_key !== oaCred.model_app_key) {
                    oaRes = await maasChat(next, JSON.stringify(parsed), { url: target, signal: init?.signal ?? req?.signal })
                  }
                } catch {
                  // 续期失败：把原响应交回宿主
                }
              }
              return oaRes
            }

            // 默认不注入思考：思考 token 计入输出、小 max_tokens 时会吞掉正文（并多花积分）。
            const thinking = option("thinking") === true
            const reshaped = reshapeChatBody(parsed, { thinking })
            if (!reshaped) {
              return Response.json({ error: { message: "CodeArts 只接受 chat/completions 请求体" } }, { status: 400 })
            }

            const send = async (useCred) => {
              const { body } = reshaped
              // 会话头：同一账号跨进程/刷新稳定（厂商有 3 会话上限）
              const ids = await sessionIdsOf(useCred)
              const target = (req?.url ?? (typeof input === "string" ? input : String(input ?? ""))) || `${CHAT_API_BASE}/chat/completions`
              // 免费模型走免费额度池（每日领取后带 maas_type: benefit 头）
              const benefit = isBenefitModel(parsed?.model)
              if (benefit) await ensureBenefit(useCred)
              return sendChat({
                cred: useCred,
                body,
                callerStream,
                model: parsed?.model,
                url: target,
                chatId: ids.chatId,
                sessionId: ids.sessionId,
                benefit,
              })
            }

            let res
            try {
              res = await send(cred)
            } catch (e) {
              // 过期判据：401，或 STS 临时凭据过期（400 APIG.0602，见 chat.mjs）
              const expiredToken =
                e?.signIn === "expired" || e?.status === 401 || /APIG\.0602|security token has expired/i.test(String(e?.message))
              if (expiredToken) {
                try {
                  const next = await refreshCredential(cred)
                  await persistCredential(client, recordOf(next), PROVIDER)
                  cred = next
                  clearUsageCache()
                  res = await send(cred)
                } catch (refreshError) {
                  const gone = refreshError?.signIn === "expired"
                  return Response.json(
                    { error: { message: `CodeArts 登录已失效：${refreshError?.message ?? refreshError}` } },
                    { status: 401, headers: { "X-Magpie-Sign-In": gone ? "expired" : "kept" } },
                  )
                }
              } else {
                return Response.json(
                  { error: { message: `CodeArts 请求失败：${e?.message ?? e}` } },
                  { status: e?.status === 429 ? 429 : 502, headers: { "X-Magpie-Sign-In": "kept" } },
                )
              }
            }
            return res
          },
        }
      },

      async usage(getAuth) {
        let auth
        try {
          auth = await getAuth()
        } catch {
          return { error: "读取登录态失败", signIn: "kept" }
        }
        const cred = credentialOfAny(auth)
        if (!cred) return { error: "未登录", signIn: "expired" }
        try {
          const value = await readUsage(cred)
          const bf = await benefitBalance(cred).catch(() => undefined)
          if (bf && value && !value.error) {
            value.note = [value.note, `免费额度 ${bf.balance}`].filter(Boolean).join(" · ")
          }
          // 合并 OfficeAce 积分窗口（同一张卡片）
          const oaCred0 = officeAceCredentialOf(auth) ?? readLegacyOaCredential()
          if (oaCred0) {
            try {
              const oa = await officeAceUsage(await withMaas(oaCred0))
              if (oa && !oa.error && Array.isArray(oa.windows)) {
                value.windows = [
                  ...(Array.isArray(value.windows) ? value.windows : []),
                  ...oa.windows.map((w) => ({ ...w, name: `OfficeAce · ${w.name}` })),
                ]
                value.note = [value.note, oa.balance].filter(Boolean).join(" · ")
              }
            } catch {
              // OfficeAce 读数失败不影响 CodeArts 主卡
            }
          }
          return value
        } catch (e) {
          return { error: `CodeArts 积分读取失败：${e?.message ?? e}`, signIn: e?.signIn === "expired" ? "expired" : "kept" }
        }
      },

      // ═══ 每日签到（每日领取）═══════════════════════════════════
      async checkin(getAuth) {
        let auth
        try {
          auth = await getAuth()
        } catch {
          return { outcome: "failed", message: "读取登录态失败" }
        }
        const cred = credentialOfAny(auth)
        if (!cred) return { outcome: "ineligible", message: "未登录" }
        const parts = []
        const main = await runDailyCheckin(cred)
        parts.push(main.message ?? "签到完成")
        const oaCred0 = officeAceCredentialOf(auth) ?? readLegacyOaCredential()
        if (oaCred0) {
          try {
            const r = await officeAceBonusClaim(await withMaas(oaCred0))
            parts.push(r.ok ? "OfficeAce 每日奖励已领取" : "OfficeAce 今日已领")
          } catch {
            parts.push("OfficeAce 领取失败")
          }
        }
        return { outcome: main.outcome ?? "claimed", message: parts.filter(Boolean).join("；") }
      },
    },

    // ═══ ③ 模型目录：live 优先，静态兜底 ══════════════════════
    provider: {
      id: PROVIDER,
      async models(_provider, { auth } = {}) {
        const base = oaModelsInto(staticModels())
        const cred = credentialOfAny(auth)
        if (!cred) return base
        try {
          const live = await readBuiltinModels(cred)
          if (!live?.length) return base
          const out = oaModelsInto({})
          for (const m of live) {
            const known = CATALOG.find((c) => c.id === m.id)
            out[m.id] = toModelEntry({
              id: m.id,
              name: known?.name ?? m.name ?? m.id,
              context: known?.context ?? 131_072,
              output: known?.output ?? 65_536,
              free: known?.free,
            })
          }
          // 合并 OfficeAce 的 live 目录（有 MaaS 凭据时）
          const oaCred0 = officeAceCredentialOf(auth) ?? readLegacyOaCredential()
          if (oaCred0) {
            try {
              const oa = await maasModels(await withMaas(oaCred0))
              if (oa) {
                for (const [id, m] of Object.entries(oa)) {
                  const key = `officeace-${id}`
                  out[key] = toModelEntry({ id: key, name: `OfficeAce · ${m.name}`, context: m.context, output: m.output })
                }
              }
            } catch {
              // 不影响主目录
            }
          }
          return out
        } catch {
          return base
        }
      },
    },
  }
}




// magpie / OpenCode provider plugin for Huawei Cloud CodeArts — 自研独立实现 // // 功能：华为云 OAuth 登录（PKCE + DPoP + STS）、签名聊天转发（请求改写 + // SSE 直通/折算）、模型目录、积分用量。 // // 协议事实（端点 / 签名算法 / 凭据字段）来自厂商协议本身；代码为本仓库 // 自研实现，不依赖上游插件。  import { credentialOf, credentialFromTokenResponse, refreshCredential, accountIdentityOf, persistCredential, sessionIdsOf } from "./src/auth.mjs" import { readUsage, clearUsageCache } from "./src/usage.mjs" import { runDailyCheckin } from "./src/checkin.mjs" import { CHAT_API_BASE, claimBenefit, benefitBalance } from "./src/api.mjs" import { FREE_MODELS } from "./src/models.mjs" import { beijingDay } from "./src/util.mjs" import { readBuiltinModels } from "./src/api.mjs" import { reshapeChatBody, sendChat } from "./src/chat.mjs" import { staticModels, toModelEntry, CATALOG } from "./src/models.mjs" import { startOAuthFlow, STATIONS } from "./src/oauth.mjs" import { makeLogger } from "./src/util.mjs" import {   OA_PROVIDER, OA_FALLBACK_MODELS, officeAceCredentialOf, officeAceRecordOf,   withMaas, officeAceUsage, officeAceBonusClaim, maasModels, maasChat, maasBase, } from "./src/officeace.mjs" import { OA_ICON } from "./src/officeace-icon.mjs"  export const PROVIDER = "codearts" export const PROVIDER_NAME = "CodeArts"  const NPM = "@ai-sdk/openai-compatible" const ICON = "data:image/png;base64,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" const REFRESH_LEAD_MS = 5 * 60_000  /**  * 从 magpie 账号记录取凭据：  * - oauth：`access` 是登录时写入的凭据 JSON；  * - api（粘贴）：`key` 直接是凭据 JSON（兼容嵌套 {access: "…"} 的旧导出）。  */ function credentialOfAny(auth) {   const direct = credentialOf(auth)   if (direct) return direct   const raw = typeof auth?.key === "string" ? auth.key.trim() : ""   if (!raw) return null   let parsed = null   try {     parsed = JSON.parse(raw)   } catch {     return null   }   if (!parsed || typeof parsed !== "object") return null   if (typeof parsed.access === "string") return credentialOf({ type: "oauth", access: parsed.access })   return credentialOf({ type: "oauth", access: JSON.stringify(parsed) }) }  function expiresMsOf(cred) {   const ms = Date.parse(String(cred?.expires_at ?? ""))   return Number.isFinite(ms) ? ms : 0 }  /** 凭据 → magpie 账号记录。 */ function recordOf(cred) {   const identity = accountIdentityOf(cred)   return {     type: "oauth",     access: JSON.stringify(cred),     refresh: String(cred?.refresh_token ?? ""),     expires: expiresMsOf(cred) || Date.now() + 3600_000,     ...(identity.id ? { accountId: identity.id } : {}),     ...(identity.name ? { name: identity.name } : {}),   } }  export const CodeArtsPlugin = async ({ client, magpie } = {}) => {   const log = makeLogger(client, PROVIDER)   // 免费额度：每天领取一次（失败 1 小时后重试）；领取状态按业务日   const benefitState = { day: "", claimedAt: 0 }   const ensureBenefit = async (cred) => {     const day = beijingDay()     if (benefitState.day === day && Date.now() - benefitState.claimedAt < 3600_000) return benefitState     const result = await claimBenefit(cred)     benefitState.day = day     benefitState.claimedAt = Date.now()     benefitState.ok = result.ok     if (!result.ok) log("info", `CodeArts benefit 领取未成功：${result.code} ${result.message}`)     return benefitState   }   const isBenefitModel = (model) => FREE_MODELS.has(String(model ?? "").replace(/^codearts\//, ""))   const option = (key) => {     try {       return magpie?.option?.(PROVIDER, key)     } catch {       return undefined     }   }    return {     // ═══ ① provider 表 ═══════════════════════════════════════     config(config) {       config.provider ??= {}       config.provider[PROVIDER] = {         name: PROVIDER_NAME,         icon: ICON,         npm: NPM,         api: "",         models: staticModels(),       }     },      // ═══ ② 登录 + 请求接管 + 额度 ═════════════════════════════     auth: {       provider: PROVIDER,       maxConcurrency: 3,       options: [         {           key: "thinking",           label: "默认开启思考",           description: "（默认关）打开后请求里没写 reasoning_effort 时注入 thinking: enabled；思考 token 计入输出、会多花积分。",           default: false,         },       ],       refreshLead: REFRESH_LEAD_MS,        methods: [         {           type: "oauth",           label: "华为云浏览器登录",           async authorize() {             const flow = await startOAuthFlow({ station: STATIONS.mainland, timeoutMs: 600_000 })             return {               url: flow.loginUrl,               instructions:                 "浏览器里用华为云账号完成授权，完成后自动回到 Magpie（授权链接 10 分钟内有效）。",               method: "auto",               async callback() {                 try {                   const { token, keyPair, codeVerifier } = await flow.done                   const cred = credentialFromTokenResponse(token, codeVerifier, keyPair)                   const identity = accountIdentityOf(cred)                   clearUsageCache()                   return {                     type: "success",                     access: JSON.stringify(cred),                     refresh: String(cred.refresh_token ?? ""),                     expires: expiresMsOf(cred) || Date.now() + 3600_000,                     accountId: identity.id || undefined,                     ...(identity.id ? { uid: identity.id } : {}),                   }                 } catch (e) {                   return { type: "failed", error: `CodeArts 登录未完成：${e?.message ?? e}` }                 }               },             }           },         },         {           type: "api",           label: "粘贴凭据 JSON",           placeholder: '{"access_key_id":"…","secret_access_key":"…","security_token":"…"}',         },       ],        async loader(getAuth) {         return {           baseURL: CHAT_API_BASE,           apiKey: "codearts",           async fetch(input, init = {}) {             const auth = await getAuth()             let cred = credentialOfAny(auth)             if (!cred) {               return Response.json({ error: { message: "CodeArts 未登录：先完成华为云登录或粘贴凭据" } }, { status: 401, headers: { "X-Magpie-Sign-In": "expired" } })             }              const req = input instanceof Request ? input : null             let bodyText = init?.body             if (bodyText === undefined && req) bodyText = await req.clone().text()             let parsed = null             try {               parsed = typeof bodyText === "string" ? JSON.parse(bodyText) : null             } catch {               parsed = null             }             const callerStream = parsed?.stream === true             // 默认不注入思考：思考 token 计入输出、小 max_tokens 时会吞掉正文（并多花积分）。             const thinking = option("thinking") === true             const reshaped = reshapeChatBody(parsed, { thinking })             if (!reshaped) {               return Response.json({ error: { message: "CodeArts 只接受 chat/completions 请求体" } }, { status: 400 })             }              const send = async (useCred) => {               const { body } = reshaped               // 会话头：同一账号跨进程/刷新稳定（厂商有 3 会话上限）               const ids = await sessionIdsOf(useCred)               const target = (req?.url ?? (typeof input === "string" ? input : String(input ?? ""))) || `${CHAT_API_BASE}/chat/completions`               // 免费模型走免费额度池（每日领取后带 maas_type: benefit 头）               const benefit = isBenefitModel(parsed?.model)               if (benefit) await ensureBenefit(useCred)               return sendChat({                 cred: useCred,                 body,                 callerStream,                 model: parsed?.model,                 url: target,                 chatId: ids.chatId,                 sessionId: ids.sessionId,                 benefit,               })             }              let res             try {               res = await send(cred)             } catch (e) {               // 过期判据：401，或 STS 临时凭据过期（400 APIG.0602，见 chat.mjs）               const expiredToken =                 e?.signIn === "expired" || e?.status === 401 || /APIG\.0602|security token has expired/i.test(String(e?.message))               if (expiredToken) {                 try {                   const next = await refreshCredential(cred)                   await persistCredential(client, recordOf(next), PROVIDER)                   cred = next                   clearUsageCache()                   res = await send(cred)                 } catch (refreshError) {                   const gone = refreshError?.signIn === "expired"                   return Response.json(                     { error: { message: `CodeArts 登录已失效：${refreshError?.message ?? refreshError}` } },                     { status: 401, headers: { "X-Magpie-Sign-In": gone ? "expired" : "kept" } },                   )                 }               } else {                 return Response.json(                   { error: { message: `CodeArts 请求失败：${e?.message ?? e}` } },                   { status: e?.status === 429 ? 429 : 502, headers: { "X-Magpie-Sign-In": "kept" } },                 )               }             }             return res           },         }       },        async usage(getAuth) {         let auth         try {           auth = await getAuth()         } catch {           return { error: "读取登录态失败", signIn: "kept" }         }         const cred = credentialOfAny(auth)         if (!cred) return { error: "未登录", signIn: "expired" }         try {           const value = await readUsage(cred)           const bf = await benefitBalance(cred).catch(() => undefined)           if (bf && value && !value.error) {             value.note = [value.note, `免费额度 ${bf.balance}`].filter(Boolean).join(" · ")           }           return value         } catch (e) {           return { error: `CodeArts 积分读取失败：${e?.message ?? e}`, signIn: e?.signIn === "expired" ? "expired" : "kept" }         }       },        // ═══ 每日签到（每日领取）═══════════════════════════════════       async checkin(getAuth) {         let auth         try {           auth = await getAuth()         } catch {           return { outcome: "failed", message: "读取登录态失败" }         }         const cred = credentialOfAny(auth)         if (!cred) return { outcome: "ineligible", message: "未登录" }         return runDailyCheckin(cred)       },     },      // ═══ ③ 模型目录：live 优先，静态兜底 ══════════════════════     provider: {       id: PROVIDER,       async models(_provider, { auth } = {}) {         const base = staticModels()         const cred = credentialOfAny(auth)         if (!cred) return base         try {           const live = await readBuiltinModels(cred)           if (!live?.length) return base           const out = {}           for (const m of live) {             const known = CATALOG.find((c) => c.id === m.id)             out[m.id] = toModelEntry({               id: m.id,               name: known?.name ?? m.name ?? m.id,               context: known?.context ?? 131_072,               output: known?.output ?? 65_536,               free: known?.free,             })           }           return out         } catch {           return base         }       },     },   } }  // ═══════════════════════════════════════════════════════════════════ // OfficeAce（华为云 AgentArts / MaaS）—— 第二个 provider // 与 CodeArts 共用一次华为云 OAuth 登录，凭据写到 officeace 自己的账号槽。 // ═══════════════════════════════════════════════════════════════════  function oaModelEntry(m) {   return {     id: m.id,     name: m.name,     api: { id: m.id, url: "", npm: NPM },     status: "active",     limit: { context: m.context ?? 1_000_000, output: m.output ?? 128_000 },     tool_call: true,     reasoning: true,     attachment: false,     modalities: { input: ["text"], output: ["text"] },     capabilities: {       temperature: true,       reasoning: true,       toolcall: true,       attachment: false,       input: { text: true, image: false, audio: false, video: false, pdf: false },       output: { text: true, image: false, audio: false, video: false, pdf: false },     },     cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },   } }  function oaFallbackModels() {   return Object.fromEntries(     Object.entries(OA_FALLBACK_MODELS).map(([id, def]) => [id, oaModelEntry({ id, ...def })]),   ) }  export const OfficeAcePlugin = async ({ client } = {}) => {   return {     config(config) {       config.provider ??= {}       config.provider[OA_PROVIDER] = {         name: "OfficeAce",         icon: OA_ICON,         npm: NPM,         api: "https://api.modelarts-maas.com/v2",         models: oaFallbackModels(),       }     },      auth: {       provider: OA_PROVIDER,       maxConcurrency: 3,       refreshLead: REFRESH_LEAD_MS,        methods: [         {           type: "oauth",           label: "华为云浏览器登录（OfficeAce）",           async authorize() {             const flow = await startOAuthFlow({ station: STATIONS.mainland, timeoutMs: 600_000 })             return {               url: flow.loginUrl,               instructions: "用同一个华为云账号登录；授权后自动读取 MaaS 凭据（CodeArts 卡片不用重复登录）。",               method: "auto",               async callback() {                 try {                   const { token, keyPair, codeVerifier } = await flow.done                   const base = credentialFromTokenResponse(token, codeVerifier, keyPair)                   const cred = await withMaas(base)                   return { type: "success", ...officeAceRecordOf(cred) }                 } catch (e) {                   return { type: "failed", error: `OfficeAce 登录未完成：${e?.message ?? e}` }                 }               },             }           },         },         {           type: "api",           label: "粘贴凭据 JSON（OfficeAce）",           placeholder: '{"access":"…","secret":"…","securityToken":"…","modelAppKey":"…"}',         },       ],        async loader(getAuth) {         return {           baseURL: "https://api.modelarts-maas.com/v2",           apiKey: "officeace",           async fetch(input, init = {}) {             const req = input instanceof Request ? input : null             const auth = await getAuth()             let cred = officeAceCredentialOf(auth)             if (!cred) {               return Response.json({ error: { message: "OfficeAce 未登录：先完成华为云登录或粘贴凭据" } }, { status: 401, headers: { "X-Magpie-Sign-In": "expired" } })             }             cred = await withMaas(cred)             if (!cred.model_app_key) {               return Response.json({ error: { message: "OfficeAce：该账号未开通 MaaS（无 appKey）", type: "provider_error" } }, { status: 403 })             }             let bodyText = init?.body             if (bodyText === undefined && req) bodyText = await req.text()             const url = req?.url ?? (typeof input === "string" ? input : String(input ?? ""))             const signal = init?.signal ?? req?.signal ?? undefined             const send = (c) => maasChat(c, bodyText, { url, signal })              let res = await send(cred)             if (res.status === 401 || res.status === 403) {               const expired = /APIG\.0602|security token has expired/i.test(String(res.status))               try {                 const next = await refreshCredential(cred)                 const renewed = await withMaas(next)                 if (renewed.model_app_key && renewed.model_app_secret) {                   cred = renewed                   res = await send(cred)                 }               } catch {                 // 续期失败：把原响应交回去（magpie 会换号）               }               if (expired && res.status !== 200) {                 return new Response(res.body, { status: res.status, headers: { "X-Magpie-Sign-In": "expired" } })               }             }             return res           },         }       },        async usage(getAuth) {         const cred = officeAceCredentialOf(await getAuth())         if (!cred) return { error: "未登录", signIn: "expired" }         return officeAceUsage(cred)       },        async checkin(getAuth) {         const cred = officeAceCredentialOf(await getAuth())         if (!cred) return { outcome: "ineligible", message: "未登录" }         const r = await officeAceBonusClaim(cred)         return r.ok           ? { outcome: "claimed", message: "OfficeAce 每日奖励已领取" }           : { outcome: "done", message: `今天已领取或暂不可领（${r.code}）` }       },     },      provider: {       id: OA_PROVIDER,       async models(_provider, { auth } = {}) {         const cred = officeAceCredentialOf(auth)         if (!cred) return oaFallbackModels()         try {           const full = await withMaas(cred)           if (!full.model_app_key) return oaFallbackModels()           const live = await maasModels(full)           if (!live) return oaFallbackModels()           return Object.fromEntries(             Object.entries(live).map(([id, m]) => [id, oaModelEntry(m)]),           )         } catch {           return oaFallbackModels()         }       },     },   } }


// ═══════════════════════════════════════════════════════════════════
// OfficeAce（华为云 AgentArts / MaaS）—— 第二个 provider
// 与 CodeArts 共用一次华为云 OAuth 登录，凭据写到 officeace 自己的账号槽。
// ═══════════════════════════════════════════════════════════════════

function oaModelEntry(m) {
  return {
    id: m.id,
    name: m.name,
    api: { id: m.id, url: "", npm: NPM },
    status: "active",
    limit: { context: m.context ?? 1_000_000, output: m.output ?? 128_000 },
    tool_call: true,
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
  }
}

function oaFallbackModels() {
  return Object.fromEntries(
    Object.entries(OA_FALLBACK_MODELS).map(([id, def]) => [id, oaModelEntry({ id, ...def })]),
  )
}

export const OfficeAcePlugin = async ({ client } = {}) => {
  return {
    config(config) {
      config.provider ??= {}
      config.provider[OA_PROVIDER] = {
        name: "OfficeAce",
        icon: OA_ICON,
        npm: NPM,
        api: "https://api.modelarts-maas.com/v2",
        models: oaFallbackModels(),
      }
    },

    auth: {
      provider: OA_PROVIDER,
      maxConcurrency: 3,
      refreshLead: REFRESH_LEAD_MS,

      methods: [
        {
          type: "oauth",
          label: "华为云浏览器登录（OfficeAce）",
          async authorize() {
            const flow = await startOAuthFlow({ station: STATIONS.mainland, timeoutMs: 600_000 })
            return {
              url: flow.loginUrl,
              instructions: "用同一个华为云账号登录；授权后自动读取 MaaS 凭据（CodeArts 卡片不用重复登录）。",
              method: "auto",
              async callback() {
                try {
                  const outcome = await (flow.result ?? flow.done)
                  const { token, keyPair, codeVerifier } = outcome
                  const base = credentialFromTokenResponse(token, codeVerifier, keyPair)
                  const cred = await withMaas(base)
                  const record = officeAceRecordOf(cred)
                  const identity = accountIdentityOf(cred)
                  return {
                    type: "success",
                    ...record,
                    ...(identity.id ? { accountId: identity.id, uid: identity.id } : {}),
                  }
                } catch (e) {
                  return { type: "failed", error: `OfficeAce 登录未完成：${e?.message ?? e}` }
                }
              },
            }
          },
        },
        {
          type: "api",
          label: "粘贴凭据 JSON（OfficeAce）",
          placeholder: '{"access":"…","secret":"…","securityToken":"…","modelAppKey":"…"}',
        },
      ],

      async loader(getAuth) {
        return {
          baseURL: "https://api.modelarts-maas.com/v2",
          apiKey: "officeace",
          async fetch(input, init = {}) {
            const req = input instanceof Request ? input : null
            const auth = await getAuth()
            let cred = officeAceCredentialOf(auth)
            if (!cred) {
              return Response.json({ error: { message: "OfficeAce 未登录：先完成华为云登录或粘贴凭据" } }, { status: 401, headers: { "X-Magpie-Sign-In": "expired" } })
            }
            cred = await withMaas(cred)
            // 订阅接口带最新 MaaS 凭据（CLAW 的 appKey 可能已轮换），用它覆盖
            try {
              const sub = await officeAceUsage(cred)
              if (sub?.maas?.model_app_key) cred = { ...cred, ...sub.maas }
            } catch {
              // 不影响主流程
            }
            if (!cred.model_app_key) {
              return Response.json({ error: { message: "OfficeAce：该账号未开通 MaaS（无 appKey）", type: "provider_error" } }, { status: 403 })
            }
            let bodyText = init?.body
            if (bodyText === undefined && req) bodyText = await req.text()
            try {
              const p = JSON.parse(bodyText)
              if (p.model) p.model = String(p.model).replace(/^officeace\//, "")
              // glm-5.3 系强制思考，关不掉；用 low 档最省 token（网关不接受 disabled）
              if (p.thinking === undefined) p.thinking = { type: "enabled" }
              if (p.reasoning_effort === undefined) p.reasoning_effort = "low"
              bodyText = JSON.stringify(p)
            } catch {
              // 非 JSON 原样发
            }
            // 目标必须是 MaaS 上游，不能用 magpie 传进来的内部虚拟 URL
            const target = `${maasBase(cred)}/v2/chat/completions`
            const signal = init?.signal ?? req?.signal ?? undefined
            const send = (c) => maasChat(c, bodyText, { url: `${maasBase(c)}/v2/chat/completions`, signal })

            let res = await send(cred)
            if (res.status === 401 || res.status === 403) {
              const expired = /APIG\.0602|security token has expired/i.test(String(res.status))
              try {
                const next = await refreshCredential(cred)
                const renewed = await withMaas(next)
                if (renewed.model_app_key && renewed.model_app_secret) {
                  cred = renewed
                  res = await send(cred)
                }
              } catch {
                // 续期失败：把原响应交回去（magpie 会换号）
              }
              if (expired && res.status !== 200) {
                return new Response(res.body, { status: res.status, headers: { "X-Magpie-Sign-In": "expired" } })
              }
            }
            return res
          },
        }
      },

      async usage(getAuth) {
        const cred = officeAceCredentialOf(await getAuth())
        if (!cred) return { error: "未登录", signIn: "expired" }
        return officeAceUsage(cred)
      },

      async checkin(getAuth) {
        const cred = officeAceCredentialOf(await getAuth())
        if (!cred) return { outcome: "ineligible", message: "未登录" }
        const r = await officeAceBonusClaim(cred)
        return r.ok
          ? { outcome: "claimed", message: "OfficeAce 每日奖励已领取" }
          : { outcome: "done", message: `今天已领取或暂不可领（${r.code}）` }
      },
    },

    provider: {
      id: OA_PROVIDER,
      async models(_provider, { auth } = {}) {
        const cred = officeAceCredentialOf(auth)
        if (!cred) return oaFallbackModels()
        try {
          const full = await withMaas(cred)
          if (!full.model_app_key) return oaFallbackModels()
          const live = await maasModels(full)
          if (!live) return oaFallbackModels()
          return Object.fromEntries(
            Object.entries(live).map(([id, m]) => [id, oaModelEntry(m)]),
          )
        } catch {
          return oaFallbackModels()
        }
      },
    },
  }
}
