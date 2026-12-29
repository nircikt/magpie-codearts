// src/util.mjs —— 通用小工具（自研插件基础件）
import { randomBytes } from "node:crypto"

export const utf8 = (s) => new TextEncoder().encode(String(s ?? ""))

export function hex(u8) {
  return Array.from(u8).map((b) => b.toString(16).padStart(2, "0")).join("")
}

export function randomHex(n) {
  return hex(randomBytes(n))
}

export function b64url(u8) {
  let s = ""
  for (const b of u8) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

// RFC 3986：签名与网关都按 unreserved 之外全转义
export const rfc3986 = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)

export const isRecord = (x) => x !== null && typeof x === "object" && !Array.isArray(x)

export function asRecord(x) {
  return isRecord(x) ? x : {}
}

export function num(x) {
  const n = typeof x === "string" ? Number(x.trim()) : Number(x)
  return Number.isFinite(n) ? n : undefined
}

export function firstOf(...values) {
  for (const v of values) {
    if (typeof v === "string" && v.trim()) return v
    if (typeof v === "number" && Number.isFinite(v)) return String(v)
  }
  return ""
}

/** 解码 base64url 或标准 base64 的 JSON 段，失败给 null。 */
export function b64Json(s) {
  if (typeof s !== "string" || !s) return null
  try {
    const t = s.replace(/-/g, "+").replace(/_/g, "/")
    const bin = atob(t + "=".repeat((4 - (t.length % 4)) % 4))
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0))
    const text = new TextDecoder().decode(bytes)
    const parsed = JSON.parse(text)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** 东八区今天的 YYYY-MM-DD。 */
export function beijingDay(ms = Date.now()) {
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10)
}

/** 可中断 sleep：宿主取消时立即 499，不再白等退避/轮询定时器。 */
export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const cancelled = () => Object.assign(new Error("请求已取消"), { status: 499, signIn: "kept" })
    if (signal?.aborted) return reject(cancelled())
    const detach = () => signal?.removeEventListener?.("abort", onAbort)
    const onAbort = () => {
      clearTimeout(timer)
      detach()
      reject(cancelled())
    }
    const timer = setTimeout(() => {
      detach()
      resolve()
    }, ms)
    signal?.addEventListener?.("abort", onAbort, { once: true })
  })
}

/** 日志通道（无则静默）。 */
export function makeLogger(client, service) {
  return (level, message) => {
    try {
      client?.app?.log?.({ body: { service, level, message } })
    } catch {
      // 没有日志通道就算了
    }
  }
}
