// magpie / OpenCode provider plugin for Huawei Cloud CodeArts — 自研独立实现
//
// 功能：华为云 OAuth 登录（PKCE + DPoP + STS）、签名聊天转发（请求改写 +
// SSE 直通/折算）、模型目录、积分用量。
//
// 协议事实（端点 / 签名算法 / 凭据字段）来自厂商协议本身；代码为本仓库
// 自研实现，不依赖上游插件。

import { credentialOf, credentialFromTokenResponse, refreshCredential, accountIdentityOf, persistCredential, sessionIdsOf } from "./src/auth.mjs"
import { readUsage, clearUsageCache } from "./src/usage.mjs"
import { CHAT_API_BASE, claimBenefit, benefitBalance } from "./src/api.mjs"
import { FREE_MODELS } from "./src/models.mjs"
import { beijingDay } from "./src/util.mjs"
import { readBuiltinModels } from "./src/api.mjs"
import { reshapeChatBody, sendChat } from "./src/chat.mjs"
import { staticModels, toModelEntry, CATALOG } from "./src/models.mjs"
import { startOAuthFlow, STATIONS } from "./src/oauth.mjs"
import { makeLogger } from "./src/util.mjs"

export const PROVIDER = "codearts"
export const PROVIDER_NAME = "CodeArts"

const NPM = "@ai-sdk/openai-compatible"
const REFRESH_LEAD_MS = 5 * 60_000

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
        npm: NPM,
        api: "",
        models: staticModels(),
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
                  const { token, keyPair, codeVerifier } = await flow.done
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
          return value
        } catch (e) {
          return { error: `CodeArts 积分读取失败：${e?.message ?? e}`, signIn: e?.signIn === "expired" ? "expired" : "kept" }
        }
      },
    },

    // ═══ ③ 模型目录：live 优先，静态兜底 ══════════════════════
    provider: {
      id: PROVIDER,
      async models(_provider, { auth } = {}) {
        const base = staticModels()
        const cred = credentialOfAny(auth)
        if (!cred) return base
        try {
          const live = await readBuiltinModels(cred)
          if (!live?.length) return base
          const out = {}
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
          return out
        } catch {
          return base
        }
      },
    },
  }
}
