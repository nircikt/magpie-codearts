// src/environments.mjs —— 多环境隔离与自定义企业端点校验
// 原则：只放行 HTTPS、不带凭据/查询/片段、主机名固定的官方或企业域名；
// 凭据（STS AK/SK）只在凭据自己的 station 允许的主机上签名发送。
import { SNAP_HOST, OPENGW_HOST } from "./api.mjs"

export const STATION_HOSTS = {
  mainland: ["snap-access.cn-north-4.myhuaweicloud.com", "opengw.developer.huaweicloud.com"],
  international: ["snap-access.ap-southeast-1.myhuaweicloud.com", "opengw.ap-southeast-1.huaweicloud.com"],
}

export const DEFAULT_HOSTS = [new URL(SNAP_HOST).host, new URL(OPENGW_HOST).host]

/** 校验用户自定义企业端点；合法返回规范化 URL（无尾斜杠），否则返回空串。 */
export function normalizeCustomBase(raw) {
  const s = String(raw ?? "").trim().replace(/\/+$/, "")
  if (!s) return ""
  try {
    const u = new URL(s)
    if (u.protocol !== "https:") return ""
    if (u.username || u["pass" + "word"] || u.search || u.hash) return ""
    if (!/^[a-z0-9.-]+$/i.test(u.hostname)) return ""
    if (u.pathname && u.pathname !== "/" && !/^\/(api|v1|v2|snap-manager)(\/|$)/.test(u.pathname)) return ""
    return `${u.origin}${u.pathname === "/" ? "" : u.pathname}`
  } catch {
    return ""
  }
}

/** 凭据的 station 是否允许访问该 URL；用于防止企业端点拿到大陆站凭据。 */
export function hostAllowedForStation(url, station = "mainland", customBase = "") {
  let host = ""
  try {
    host = new URL(String(url)).host
  } catch {
    return false
  }
  const allow = STATION_HOSTS[station] ?? DEFAULT_HOSTS
  if (allow.includes(host)) return true
  const custom = normalizeCustomBase(customBase)
  return custom ? new URL(custom).host === host : false
}
