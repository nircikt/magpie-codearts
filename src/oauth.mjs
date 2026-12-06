// src/oauth.mjs —— 华为云 OAuth 登录（PKCE + DPoP + STS），自研实现
import { createServer } from "node:http"
import { randomHex } from "./util.mjs"
import { generatePkcePair, generateDpopKeyPair } from "./crypto.mjs"
import { exchangeAuthorizationCode, CLIENT_ID, REDIRECT_PATH } from "./auth.mjs"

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

const DONE_HTML = `<!doctype html><meta charset="utf-8"><title>CodeArts</title>
<body style="font-family:system-ui;padding:40px;text-align:center">
<h2>登录已收到</h2><p>可以关闭这个窗口，回到 Magpie。</p></body>`

/**
 * 起一次登录：随机空闲端口 + 回环回调，浏览器授权后拿 code 换 STS 凭据。
 * 返回 { port, loginUrl, done }；done 在拿到凭据后 resolve（含凭据对象）。
 */
export async function startOAuthFlow({ station = STATIONS.mainland, fetcher = fetch, timeoutMs = 240_000 } = {}) {
  const pkce = await generatePkcePair()
  const keyPair = await generateDpopKeyPair()
  const ticketId = randomHex(16)

  let settle
  const done = new Promise((resolve, reject) => {
    settle = { resolve, reject }
  })
  let answered = false

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    if (url.pathname !== REDIRECT_PATH) {
      res.writeHead(404).end("not found")
      return
    }
    if (answered) {
      res.writeHead(409).end("sign-in already completed")
      return
    }
    const code = url.searchParams.get("code")
    if (!code) {
      res.writeHead(400).end("missing code")
      return
    }
    answered = true
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(DONE_HTML)
    exchangeAuthorizationCode(code, pkce.codeVerifier, server.address().port, keyPair, fetcher)
      .then((token) => settle.resolve({ token, keyPair, codeVerifier: pkce.codeVerifier }))
      .catch(settle.reject)
  })

  const port = await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve(server.address().port))
  })

  const timer = setTimeout(() => settle.reject(new Error(`CodeArts 登录超时（${Math.round(timeoutMs / 1000)} 秒未完成授权）`)), timeoutMs)
  const close = () => {
    clearTimeout(timer)
    try {
      server.close()
    } catch {
      // ignore
    }
  }
  done.finally(close).catch(() => {})

  return { port, loginUrl: buildAuthorizeUrl(port, pkce, ticketId, station), done }
}
