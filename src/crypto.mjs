// src/crypto.mjs —— SHA-256 / HMAC / PKCE / DPoP（ES256 P-256）
import { utf8, b64url, randomHex, hex } from "./util.mjs"

const subtle = globalThis.crypto?.subtle

async function digestSha256(data) {
  const d = await subtle.digest("SHA-256", data)
  return new Uint8Array(d)
}

export async function sha256Hex(data) {
  return hex(await digestSha256(data))
}

export async function sha256B64url(data) {
  return b64url(await digestSha256(data))
}

export async function hmacSha256Hex(key, data) {
  const cryptoKey = await subtle.importKey("raw", utf8(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const sig = await subtle.sign("HMAC", cryptoKey, data)
  return hex(new Uint8Array(sig))
}

/** PKCE：48 字节随机 verifier + S256 challenge。 */
export async function generatePkcePair() {
  const codeVerifier = b64url(crypto.getRandomValues(new Uint8Array(48)))
  const challenge = await sha256B64url(utf8(codeVerifier))
  return { codeVerifier, codeChallenge: challenge }
}

/** DPoP 密钥对（P-256），返回可持久化的私钥 JWK。 */
export async function generateDpopKeyPair() {
  const pair = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])
  const jwk = await subtle.exportKey("jwk", pair.privateKey)
  return {
    privateKeyJwk: { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, d: jwk.d },
    publicKeyJwk: { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y },
  }
}

/** 从持久化私钥 JWK 恢复密钥对。 */
export function keyPairFromStoredJwk(jwk) {
  const j = jwk ?? {}
  return {
    privateKeyJwk: { kty: "EC", crv: "P-256", x: j.x, y: j.y, d: j.d },
    publicKeyJwk: { kty: "EC", crv: "P-256", x: j.x, y: j.y },
  }
}

/** RFC 9449 dpop+jwt 证明：header 带公钥 JWK，payload 带 htm/htu/iat/jti。 */
export async function signDpopJws(keyPair, htm, htu) {
  const header = { alg: "ES256", typ: "dpop+jwt", jwk: keyPair.publicKeyJwk }
  const payload = { htm, htu, iat: Math.floor(Date.now() / 1000), jti: randomHex(32) }
  const signingInput = `${b64url(utf8(JSON.stringify(header)))}.${b64url(utf8(JSON.stringify(payload)))}`
  const key = await subtle.importKey("jwk", keyPair.privateKeyJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"])
  const sig = await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, utf8(signingInput))
  // WebCrypto ECDSA 输出 r||s 原始格式，正是 JWS ES256 的签名体
  return `${signingInput}.${b64url(new Uint8Array(sig))}`
}
