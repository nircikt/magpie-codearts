// src/v11.mjs —— 华为云 V11-HMAC-SHA256 签名（OfficeAce subscription 用）
// 与 SDK-HMAC 的差异（实测要点）：
//   * 签名密钥是派生出来的：HMAC(HMAC(ak, sk), scope + 0x01) 取前 32 字节的 hex 串；
//   * X-Security-Token 与 x-subscription-type: v2 是必带头；
//   * 规范 URI 逐段解码再编码。
import { createHash, createHmac } from "node:crypto"
import { rfc3986 } from "./util.mjs"
import { canonicalQuery, sdkDateStamp } from "./sign.mjs"

export const OA_REGION = "cn-southwest-2"
export const OA_SERVICE = "apic"

/** V11 签名：返回应随请求发出的头。 */
export function signV11(urlStr, cred, method = "GET", body, dateOverride) {
  const url = new URL(urlStr)
  const xdate = dateOverride ?? sdkDateStamp()
  const path = url.pathname
    .split("/")
    .map((s) => rfc3986(decodeURIComponent(s)))
    .join("/")
  const canonicalUri = path.endsWith("/") ? path : `${path}/`

  const original = {
    "x-subscription-type": "v2",
    "X-Sdk-Date": xdate,
    "X-Security-Token": String(cred.security_token ?? "").trim(),
    Host: url.host,
  }
  if (String(method).toUpperCase() === "POST") original["Content-Type"] = "application/json;charset=utf8"
  if (cred.project_id) original["X-Project-ID"] = cred.project_id

  const lower = {}
  for (const [k, v] of Object.entries(original)) {
    lower[k.toLowerCase()] = String(v).trim().replace(/\s+/g, " ")
  }
  const signedHeaders = Object.keys(lower).sort()
  const canonicalHeaders = signedHeaders.map((h) => `${h}:${lower[h]}\n`).join("")
  const payloadHash = createHash("sha256").update(body ?? "", "utf8").digest("hex")
  const canonicalRequest = [method.toUpperCase(), canonicalUri, canonicalQuery(url), canonicalHeaders, signedHeaders.join(";"), payloadHash].join("\n")

  const scope = `${xdate.slice(0, 8)}/${OA_REGION}/${OA_SERVICE}`
  const stringToSign = [
    "V11-HMAC-SHA256",
    xdate,
    scope,
    createHash("sha256").update(canonicalRequest).digest("hex"),
  ].join("\n")

  const u1 = createHmac("sha256", cred.access_key_id).update(cred.secret_access_key).digest()
  const derivedKey = createHmac("sha256", u1)
    .update(Buffer.concat([Buffer.from(scope, "utf8"), Buffer.from([1])]))
    .digest()
    .subarray(0, 32)
    .toString("hex")
  const signature = createHmac("sha256", Buffer.from(derivedKey, "utf8")).update(stringToSign).digest("hex")

  return {
    ...original,
    Authorization: `V11-HMAC-SHA256 Credential=${cred.access_key_id}/${scope}, SignedHeaders=${signedHeaders.join(";")}, Signature=${signature}`,
  }
}
