// src/oauth.mjs —— 华为云 OAuth 登录（PKCE + DPoP + STS），自研实现
// 关键：回调成功后必须 307 跳回 portal/login?login_succeed=true —— 华为云
// 靠这个跳转完成 SSO 上下文；直接回 200 会让 magpie 判「sign-in failed」。
import { createServer } from "node:http"
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { randomHex } from "./util.mjs"
import { generatePkcePair, generateDpopKeyPair } from "./crypto.mjs"
import { accountIdentityOf, exchangeAuthorizationCode, CLIENT_ID, REDIRECT_PATH } from "./auth.mjs"

export const STATIONS = {
  mainland: { id: "mainland", portal: "https://codearts.huaweicloud.com/portal", locale: "zh-cn" },
  international: {
    id: "international",
    portal: "https://codearts.ap-southeast-1.huaweicloud.com/portal",
    locale: "en-us",
    login: "https://auth.huaweicloud.com/authui/login?site=intl",
  },
}

const OAUTH_THEME = "2"
const LOGIN_PLUGIN_NAME = "snap_AIIDE"
const LOGIN_PLUGIN_VERSION = "5.2.0"
const MIN_CALLBACK_PORT = 10000
const CALLBACK_PORT_TRIES = 20
const PENDING_FILE = () =>
  join(configDir(), "codearts-oauth-pending.json")

/**
 * magpie 账号库所在目录。
 * 0.3.10：原来 persistOAuthCredential 写死 `~/.config/magpie`，而 PENDING_FILE
 * 认 MAGPIE_CONFIG_DIR —— 设了该环境变量（测试、便携装机、多实例）时，
 * pending 文件写到 A 目录、账号却写进 B 目录，登录「成功」但账号不出现。
 */
function configDir() {
  return process.env.MAGPIE_CONFIG_DIR || join(homedir(), ".config", "magpie")
}

/** 原子替换：先写同目录临时文件再 rename，崩溃时不会留下半截账号库。 */
function writeJsonAtomic(path, value) {
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true })
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 })
    renameSync(tmp, path)
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* 临时文件可能都没建起来 */ }
    throw error
  }
}

/** 把一次成功的 OAuth 凭据直接写进 magpie 账号槽（不依赖 magpie 调 callback）。
 *  magpie GUI 登录流程中插件实例会被重建，callback 可能永远不被调用；
 *  回调服务器拿到 token 后自己落盘，才是可靠的写入路径。 */
function randomSessionSeed() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("")
}

export function persistOAuthCredential(token, codeVerifier, privateKeyJwk, providerId = "codearts", keepSessionId) {
  const authPath = join(configDir(), "plugin-auth.json")
  const c = token?.credentials
  if (!c?.access_key_id || !c?.secret_access_key) return null
  const cred = {
    access_key_id: c.access_key_id,
    secret_access_key: c.secret_access_key,
    security_token: c.security_token,
    expires_at: c.expiration,
    refresh_token: token.refresh_token,
    code_verifier: codeVerifier,
    dpop_private_key_jwk: privateKeyJwk,
    session_id: c.access_key_id.slice(0, 16),
  }
  // 账号库不存在时按空库处理：旧写法 JSON.parse 直接抛，首装用户永远写不进账号。
  let auth = {}
  try {
    const raw = readFileSync(authPath, "utf8").trim()
    if (raw) auth = JSON.parse(raw)
  } catch (error) {
    if (error?.code !== "ENOENT") throw error
  }
  if (!auth || typeof auth !== "object" || Array.isArray(auth)) auth = {}
  let old = {}
  try {
    old = JSON.parse(auth[providerId]?.access ?? "{}") ?? {}
  } catch {
    old = {}
  }
  const same = old.access_key_id === c.access_key_id
  const key = same ? providerId : `${providerId}#${c.access_key_id.slice(-8)}`
  // 账号身份必须与 index.mjs 登录回调同源：宿主按 accountIdentityOf 的 IAM principal_urn
  // 区分账号。这里若写 access_key_id 前缀，同一次登录会写出两个不同 user 的槽位
  // （插件直写一份、宿主回调一份），GUI 就冒出两个余额相同的账号。
  const identity = accountIdentityOf(cred)
  const canonicalId = identity.id || c.access_key_id.slice(0, 16)
  auth[key] = {
    type: "oauth",
    // session_id 必须和 pending / callback 用同一枚：否则同一登录写出两个稳定键，
    // 后续按 session 救援与 x-ot-session-id 都会漂移。
    access: JSON.stringify({ ...cred, session_id: keepSessionId || old.session_id || cred.session_id }),
    refresh: String(cred.refresh_token ?? ""),
    expires: Date.parse(c.expiration) || Date.now() + 3600_000,
    accountId: canonicalId,
    uid: canonicalId,
  }
  writeJsonAtomic(authPath, auth)
  return key
}

/** 回调拿到的凭据落盘：magpie 登录时插件实例会重建，内存 promise 不可靠。 */
export function writePendingOAuth(token, keyPair, codeVerifier, port, ticketId) {
  try {
    const sessionId = randomSessionSeed()
    // 原子写：回调可能在本函数写文件期间读 pending，非原子写会读到空/半截 JSON，
    // 于是 callback 退回 flow.done 生成另一枚 session_id，和直写账号库分叉。
    writeJsonAtomic(PENDING_FILE(), {
      token,
      privateKeyJwk: keyPair.privateKeyJwk,
      codeVerifier,
      port,
      sessionId,
      ticketId,
      at: Date.now(),
    })
    persistOAuthCredential(token, codeVerifier, keyPair.privateKeyJwk, "codearts", sessionId)
  } catch {
    // 写失败不影响正常流程（内存 promise 仍在）
  }
}

/** 读最近一次成功的 OAuth 结果（10 分钟内），失败给 null。 */
export function readPendingOAuth(maxAgeMs = 600_000, expectedTicket) {
  try {
    const p = JSON.parse(readFileSync(PENDING_FILE(), "utf8"))
    if (!p?.token?.credentials || Date.now() - p.at > maxAgeMs) return null
    if (expectedTicket && p.ticketId && p.ticketId !== expectedTicket) return null
    return p
  } catch {
    return null
  }
}

export function clearPendingOAuth(expectedTicket) {
  try {
    if (expectedTicket) {
      const p = JSON.parse(readFileSync(PENDING_FILE(), "utf8"))
      if (p?.ticketId && p.ticketId !== expectedTicket) return
    }
    unlinkSync(PENDING_FILE())
  } catch { /* ignore */ }
}

/** 授权页 URL（参数与官方 IDE 一致）。 */
export function buildAuthorizeUrl(port, pkce, ticketId, station = STATIONS.mainland) {
  const authorize =
    `${station.portal}/authorize?theme=${OAUTH_THEME}&locale=${station.locale}` +
    `&uri_scheme=${CLIENT_ID}&client_id=${CLIENT_ID}&port=${port}` +
    `&code_challenge=${pkce.codeChallenge}&code_challenge_method=SHA-256` +
    `&ticket_id=${ticketId}&plugin-name=${LOGIN_PLUGIN_NAME}&plugin-version=${LOGIN_PLUGIN_VERSION}`
  if (!station.login) return authorize
  return `${station.login}&locale=${station.locale}&service=${encodeURIComponent(authorize)}`
}

/** 授权完成后跳回的 URL（与官方 IDE 一致）。 */
export function buildPortalResultUrl(ok, station = STATIONS.mainland) {
  return `${station.portal}/login?login_succeed=${ok}&uri_scheme=${CLIENT_ID}&locale=${station.locale}`
}

function randomCallbackPort() {
  return Math.floor(Math.random() * (65_536 - MIN_CALLBACK_PORT)) + MIN_CALLBACK_PORT
}

/** 监听 ≥10000 的回环端口（系统分配或随机）。 */
function listenOnCallbackPort(server) {
  return new Promise((resolve, reject) => {
    let tries = 0
    const tryListen = (port) => {
      const failed = (e) => {
        if (port !== 0 && e?.code === "EADDRINUSE" && ++tries < CALLBACK_PORT_TRIES) tryListen(randomCallbackPort())
        else reject(e)
      }
      server.once("error", failed)
      server.listen(port, "127.0.0.1", () => {
        server.off("error", failed)
        const address = server.address()
        const assigned = typeof address === "object" && address ? address.port : 0
        if (assigned >= MIN_CALLBACK_PORT) {
          resolve(assigned)
          return
        }
        server.close(() => tryListen(randomCallbackPort()))
      })
    }
    tryListen(0)
  })
}

/**
 * 起一次登录：回环回调 + 307 跳回 portal，浏览器完成 SSO 后 STS 换凭据。
 * 返回 { port, loginUrl, done, close }。
 */
export async function startOAuthFlow({ station = STATIONS.mainland, fetcher = fetch, timeoutMs = 600_000 } = {}) {
  const pkce = await generatePkcePair()
  const keyPair = await generateDpopKeyPair()
  const ticketId = randomHex(32)

  let settle
  const done = new Promise((resolve, reject) => {
    settle = { resolve, reject }
  })
  let answered = false

  const server = createServer((req, res) => {
    // 用原始 URL 判路径（不做 URL 规范化）
    const raw = req.url ?? "/"
    const query = raw.indexOf("?")
    const path = query < 0 ? raw : raw.slice(0, query)
    if (path !== REDIRECT_PATH) {
      res.writeHead(404).end("Not found")
      return
    }
    if (req.method !== "GET") {
      res.writeHead(405, { Allow: "GET" }).end("Method not allowed")
      return
    }
    if (answered) {
      res.writeHead(409).end("This sign-in is already being completed")
      return
    }
    answered = true
    const url = new URL(raw, `http://127.0.0.1:${req.socket.localPort}`)
    const code = url.searchParams.get("code")
    if (!code) {
      const said = url.searchParams.get("error_description") || url.searchParams.get("error") || "the callback came back without a code"
      res.writeHead(307, { Location: buildPortalResultUrl(false, station) }).end()
      settle.reject(new Error(`CodeArts 登录失败：${said}`))
      return
    }
    const port = req.socket.localPort ?? 0
    void exchangeAuthorizationCode(code, pkce.codeVerifier, port, keyPair, fetcher)
      .then((token) => {
        // 落盘 + settle：magpie 的 callback 可能在插件重建后调用
        writePendingOAuth(token, keyPair, pkce.codeVerifier, port, ticketId)
        // 307 跳回 portal 完成 SSO —— 必须等浏览器拿到这个跳转
        res.writeHead(307, { Location: buildPortalResultUrl(true, station) }).end()
        settle.resolve({ token, keyPair, codeVerifier: pkce.codeVerifier })
      })
      .catch((error) => {
        res.writeHead(307, { Location: buildPortalResultUrl(false, station) }).end()
        settle.reject(error)
      })
  })

  const port = await listenOnCallbackPort(server)
  const timer = setTimeout(() => settle.reject(new Error(`CodeArts 登录超时（${Math.round(timeoutMs / 1000)} 秒未完成授权）`)), timeoutMs)
  timer.unref?.()
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    clearTimeout(timer)
    try {
      server.close()
    } catch {
      // ignore
    }
  }
  done.catch(() => {}).finally(close)

  return { port, ticketId, loginUrl: buildAuthorizeUrl(port, pkce, ticketId, station), done, close }
}
