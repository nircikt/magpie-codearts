// src/sign.mjs —— 华为云 SDK-HMAC-SHA256 请求签名（厂商协议，自研实现）
import { utf8, rfc3986 } from "./util.mjs"
import { sha256Hex, hmacSha256Hex } from "./crypto.mjs"

const DATE_RE = /[-:]/g

/** x-sdk-date：ISO8601 去分隔符，秒级。 */
export function sdkDateStamp(ms = Date.now()) {
  return new Date(ms).toISOString().replace(DATE_RE, "").replace(/\.\d+Z$/, "Z")
}

/** query 按 key、再按 value 排序后逐对转义（RFC 3986）。 */
export function canonicalQuery(url) {
  return [...url.searchParams.entries()]
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
    .map(([k, v]) => `${rfc3986(k)}=${rfc3986(v)}`)
    .join("&")
}

/** 规范请求：METHOD\nURI\nQUERY\n头行\n\nSignedHeaders\nPayloadHash。 */
export function buildCanonicalRequest(method, uri, query, headerPairs, payloadHash) {
  const keys = [...headerPairs.keys()].sort()
  const lines = keys.map((k) => `${k}:${headerPairs.get(k) ?? ""}`)
  return [method, uri, query, lines.join("\n"), "", keys.join(";"), payloadHash].join("\n")
}

/**
 * 签一个华为云请求，返回应合并进请求的头（含 Authorization 与参与签名的头）。
 * extraHeaders 会参与签名，因此必须原样发送，否则服务端校验失败。
 */
export async function signRequestHuawei(ak, sk, securityToken, method, urlStr, body, extraHeaders, dateStamp) {
  const url = new URL(urlStr)
  let uri = url.pathname
  if (!uri.endsWith("/")) uri += "/"
  const query = canonicalQuery(url)
  const stamp = dateStamp ?? sdkDateStamp()
  const payloadHash = await sha256Hex(body ?? new Uint8Array())

  const headers = new Map()
  headers.set("host", url.host)
  headers.set("x-sdk-date", stamp)
  headers.set("x-sdk-content-sha256", payloadHash)
  if (securityToken) headers.set("x-security-token", securityToken)
  if (extraHeaders) for (const [k, v] of Object.entries(extraHeaders)) headers.set(k.toLowerCase(), v)
  // 1.0.26：只有调用方没给 content-type 时才补 application/json。旧版非 GET 无条件覆盖，
  // 而 44 行已把调用方的值放进了签名头集合 —— 「签的名 ≠ 发出的头」，服务端严格验签必失败；
  // 顺带把 officeace 显式传的 `application/json;charset=utf8` 的 charset 一起吃掉了。
  // 对照 src/v11.mjs:29 的 POST 正确保留 charset。
  if (String(method).toUpperCase() !== "GET" && !headers.has("content-type")) {
    headers.set("content-type", "application/json")
  }

  const canonical = buildCanonicalRequest(String(method).toUpperCase(), uri, query, headers, payloadHash)
  const canonicalHash = await sha256Hex(utf8(canonical))
  const stringToSign = `SDK-HMAC-SHA256\n${stamp}\n${canonicalHash}`
  const signature = await hmacSha256Hex(sk, utf8(stringToSign))
  const signedHeaders = [...headers.keys()].sort()
  headers.set("Authorization", `SDK-HMAC-SHA256 Access=${ak},SignedHeaders=${signedHeaders.join(";")},Signature=${signature}`)
  return headers
}
