// src/localsignin.mjs —— 本机 CodeArts Agent IDE / CodeArts Desktop 的内部登录通道
// （从官方客户端逆向得到，纯读取、可单测、可注入 I/O）。
//
// 两条通道都只读，绝不写、绝不打开原文件（IDE 的 state.vscdb 先拷副本再读）、
// 绝不花掉一次性 refresh token（Desktop 的续期是等它自己续后重读文件）。
// 任何一步失败都返回 `{ reason, missing? }`，绝不抛、绝不把密钥原文写进错误里。

import { createDecipheriv, createHash } from "node:crypto"
import { closeSync, mkdtempSync, openSync, readFileSync, readdirSync, readSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { isAbsolute, join, posix, win32 } from "node:path"
import { STATIONS } from "./oauth.mjs"
import { asRecord, firstOf } from "./util.mjs"

// ═══ IDE（CodeArts Agent，VS Code 风格 state.vscdb）══════════════════

const IDE_SOURCE = "codearts-agent-ide"
const IDE_APP_DIR = "codearts-agent"
const IDE_STATE_KEY = "huaweicloud.codearts-snap"
// 超过这个大小的 state 库不拷贝（防止误把巨型库整份复制）。
const IDE_DB_MAX_BYTES = 256 * 1024 * 1024
// IDE 对站点的叫法；不在此表的值是本插件不认识的站点，不从中登录。
const IDE_STATIONS = {
  international: "international",
  mainland: "mainland",
  china: "mainland",
  cn: "mainland",
  domestic: "mainland",
}

/**
 * CodeArts Agent 在 `platform` 上存放 `state.vscdb` 的路径。
 * `MAGPIE_CODEARTS_IDE_STATE` 优先（直接指向该文件）；三平台路径如下：
 * - win32：`%APPDATA%\codearts-agent\User\globalStorage\state.vscdb`
 * - darwin：`~/Library/Application Support/codearts-agent/User/globalStorage/state.vscdb`
 * - 其它（Linux）：`$XDG_CONFIG_HOME`（相对值忽略，退回 `~/.config`）下同一路径
 * 没有可查的位置时返回 ""。
 */
export function ideStatePath(platform = process.platform, env = process.env, home = homedir()) {
  const override = firstOf(env?.MAGPIE_CODEARTS_IDE_STATE)
  if (override) return override
  const tail = [IDE_APP_DIR, "User", "globalStorage", "state.vscdb"]
  if (platform === "win32") {
    const appData = firstOf(env?.APPDATA) || (firstOf(home) ? win32.join(home, "AppData", "Roaming") : "")
    return appData ? win32.join(appData, ...tail) : ""
  }
  if (platform === "darwin") {
    return firstOf(home) ? posix.join(home, "Library", "Application Support", ...tail) : ""
  }
  const xdg = firstOf(env?.XDG_CONFIG_HOME)
  const config = xdg && isAbsolute(xdg) ? xdg : firstOf(home) ? posix.join(home, ".config") : ""
  return config ? posix.join(config, ...tail) : ""
}

/** IDE 的 `stationType` 对应的站点 id；空值按大陆站；不认识的值返回 null。 */
function ideStationOf(stationType) {
  if (stationType === undefined || stationType === null || stationType === "") return STATIONS.mainland.id
  return IDE_STATIONS[String(stationType).trim().toLowerCase()] ?? null
}

function safeJson(text) {
  try {
    const parsed = JSON.parse(text)
    return typeof parsed === "object" && parsed !== null ? parsed : null
  } catch {
    return null
  }
}

/**
 * CodeArts 写日期的方式，转成毫秒（读不出给 undefined）：
 * epoch 秒/毫秒、ISO、或不带时区的 `2026-11-01[ 00:00:00]`（按东八区）。
 */
function vendorDate(v) {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v < 1e11 ? v * 1000 : v
  if (typeof v !== "string" || !v.trim()) return undefined
  const s = v.trim()
  if (/^\d+$/.test(s)) return vendorDate(Number(s))
  const local = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}(?::\d{2})?))?$/.exec(s)
  const at = local ? Date.parse(`${local[1]}T${local[2] ?? "00:00:00"}+08:00`) : Date.parse(s)
  return Number.isNaN(at) ? undefined : at
}

/** 把站点值安全地写进错误消息（只保留可打印的短串，绝不带密钥）。 */
function safeStationWord(v) {
  const s = String(v ?? "")
  return /^[\w.-]{1,40}$/.test(s) ? s : "unrecognised"
}

/**
 * IDE 里 `huaweicloud.codearts-snap` 的值 → `{ cred, station }`；
 * 没有可用登录时返回 `{ reason }`（原因绝不携带任何凭据值）。
 */
function ideCredentialFromValue(value) {
  const text = typeof value === "string" ? value : value instanceof Uint8Array ? new TextDecoder().decode(value) : ""
  if (!text) return { reason: "CodeArts Agent is not signed in on this machine" }
  const stored = safeJson(text)
  if (!stored) return { reason: "CodeArts Agent's stored sign-in could not be read" }
  let user = stored.userInfoKey
  if (typeof user === "string") user = safeJson(user)
  let origin = asRecord(user).originData
  if (typeof origin === "string") origin = safeJson(origin)
  origin = asRecord(origin)
  const ak = firstOf(origin.accessKey)
  const sk = firstOf(origin.secretKey)
  const token = firstOf(origin.securityToken)
  if (!ak || !sk || !token) return { reason: "CodeArts Agent is not signed in on this machine (its stored sign-in has no credential)" }
  const domainId = firstOf(String(origin.domainId ?? ""))
  if (!domainId) return { reason: "CodeArts Agent's stored sign-in names no account (domainId)" }
  const station = ideStationOf(origin.stationType)
  if (!station) return { reason: `CodeArts Agent is signed in on a station this plugin doesn't know (${safeStationWord(origin.stationType)})` }
  const expires = vendorDate(origin.expiresAt)
  return {
    cred: {
      access_key_id: ak,
      secret_access_key: sk,
      security_token: token,
      ...(expires ? { expires_at: new Date(expires).toISOString() } : {}),
      domain_id: domainId,
      // 让 accountIdentityOf() 得到稳定身份：否则本机登录 id=""，
      // 多账号去重/缓存键/救援账本都会退到每次续期都变的 AK。
      user_id: domainId,
      station,
      source: IDE_SOURCE,
    },
    station,
  }
}

/** Bun 宿主下的默认查询：用 `globalThis.Bun.sqlite` 打开副本，读 ItemTable。 */
function defaultIdeQuery(dbFile) {
  const sqlite = globalThis.Bun?.sqlite
  if (!sqlite) throw new Error("no sqlite driver on this host")
  const db = new sqlite.Database(dbFile)
  try {
    const stmt = db.prepare("SELECT value FROM ItemTable WHERE key = ?")
    try {
      const row = stmt.get(IDE_STATE_KEY)
      return row?.value ?? null
    } finally {
      stmt.finalize?.()
    }
  } finally {
    db.close()
  }
}

function maybeAwait(v) {
  return v && typeof v.then === "function" ? v : v
}

/** 清掉拷贝出来的副本：自己建的目录整删，调用方给的目录只删副本文件。 */
function cleanupCopy(dir, ownDir, names) {
  if (!dir) return
  if (ownDir) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* 尽力而为 */ }
    return
  }
  for (const n of names) {
    try { unlinkSync(join(dir, n)) } catch { /* 可能本就没有 */ }
  }
}

/**
 * 从 IDE 的 `stateFile` 读登录：把 `state.vscdb`（连同 `-wal`/`-journal`）拷到
 * `copyDir`（未给则建临时目录），用注入的 `query(dbFile)` 读 `ItemTable` 里键为
 * `huaweicloud.codearts-snap` 的行，解析 `userInfoKey.originData`。
 * 成功返回 `{ cred, station }`；缺失/不可读/半写/凭据不全返回 `{ reason, missing? }`。
 * 绝不抛、绝不写原文件、绝不把密钥原文写进错误。
 */
export async function readIdeCredential(stateFile, { copyDir, query = defaultIdeQuery } = {}) {
  const fail = (reason, missing) => ({ reason, ...(missing ? { missing: true } : {}) })
  if (!stateFile) return fail("there is no place to look for CodeArts Agent on this system", true)
  let st
  try {
    st = statSync(stateFile)
  } catch (e) {
    return fail(
      e?.code === "ENOENT" ? "CodeArts Agent is not installed or not signed in on this machine" : "CodeArts Agent's state.vscdb could not be read",
      e?.code === "ENOENT",
    )
  }
  if (!st.isFile() || st.size === 0 || st.size > IDE_DB_MAX_BYTES) {
    return fail("CodeArts Agent's state.vscdb could not be read")
  }
  const ownDir = !copyDir
  let dir = ""
  try {
    dir = copyDir || mkdtempSync(join(tmpdir(), "codearts-ide-"))
    const copy = join(dir, "state.vscdb")
    writeFileSync(copy, readFileSync(stateFile), { mode: 0o600 })
    // IDE 还没折进主文件的部分：预写日志 / 回滚日志，拷贝后由副本应用（或撤销）。
    for (const suffix of ["-wal", "-journal"]) {
      try {
        writeFileSync(copy + suffix, readFileSync(stateFile + suffix), { mode: 0o600 })
      } catch {
        // 没有这个附属文件，继续
      }
    }
    let value
    try {
      value = await maybeAwait(query(copy))
    } catch {
      return fail("CodeArts Agent's state.vscdb could not be read")
    }
    return ideCredentialFromValue(value)
  } catch {
    return fail("CodeArts Agent's state.vscdb could not be read")
  } finally {
    cleanupCopy(dir, ownDir, ["state.vscdb", "state.vscdb-wal", "state.vscdb-journal"])
  }
}

// ═══ Desktop（CodeArts Desktop，Electron safeStorage）══════════════

const DESKTOP_SOURCE = "codearts-desktop"
const DESKTOP_APP_DIR = "codearts"
const DESKTOP_FILE_MAX_BYTES = 8 * 1024 * 1024

/**
 * CodeArts Desktop 在 `platform` 上存放其状态目录的路径。
 * 只支持 Windows（钥匙是 DPAPI 封的）：win32 返回 `%APPDATA%\codearts`，其它平台返回 ""。
 */
export function desktopStorePath(env = process.env, platform = process.platform) {
  if (platform !== "win32") return ""
  const appData = firstOf(env?.APPDATA)
  return appData ? win32.join(appData, DESKTOP_APP_DIR) : ""
}

/** Desktop 的 `stationType`：`HC` → mainland，其它（含空）→ international。 */
function desktopStationOf(stationType) {
  return String(stationType ?? "").trim().toLowerCase() === "hc" ? "mainland" : "international"
}

/**
 * 解开 Electron safeStorage 的 blob：base64(`v10` + nonce(12) + AES-256-GCM 密文+tag(16))。
 * 纯函数，形状不对就抛（调用方报原因，不带任何字节）。
 */
export function decryptElectronSafeStorage(blobBase64, key) {
  const blob = Buffer.from(blobBase64, "base64")
  if (blob.length < 3 + 12 + 16 || blob.subarray(0, 3).toString("latin1") !== "v10") {
    throw new Error("not a v10 blob")
  }
  const nonce = blob.subarray(3, 15)
  const tagged = blob.subarray(15)
  const decipher = createDecipheriv("aes-256-gcm", key, nonce)
  decipher.setAuthTag(tagged.subarray(tagged.length - 16))
  const plain = Buffer.concat([decipher.update(tagged.subarray(0, tagged.length - 16)), decipher.final()])
  return JSON.parse(plain.toString("utf8"))
}

// DPAPI 解封：通过 Bun 的 FFI 调 CryptUnprotectData。输入缓冲与两个 DATA_BLOB
// 结构放在模块作用域：Bun 的 ptr() 给出地址但不固定缓冲，短命缓冲可能在系统调用
// 运行期间被回收。
const dpapiHeld = { data: null, inBlob: new Uint8Array(16), outBlob: new Uint8Array(16) }
let dpapiPromise = null

function fillDataBlob(target, buf, ptr) {
  const dv = new DataView(target.buffer)
  dv.setUint32(0, buf.length, true)
  dv.setBigUint64(8, BigInt(ptr(buf)), true)
}

function readDataBlob(target, toArrayBuffer, localFree) {
  const dv = new DataView(target.buffer)
  const size = dv.getUint32(0, true)
  const p = dv.getBigUint64(8, true)
  if (!p || !size) return null
  const out = Buffer.from(new Uint8Array(toArrayBuffer(Number(p), 0, size)))
  localFree(Number(p))
  return out
}

/** 默认 DPAPI 解封：用 `globalThis.Bun.native` 调 CryptUnprotectData；没有则抛错。 */
async function defaultDpapi(sealed) {
  if (!globalThis.Bun) throw new Error("Windows DPAPI is not available: Bun is not the host")
  if (!dpapiPromise) {
    dpapiPromise = (async () => {
      if (process.platform !== "win32") throw new Error("Windows DPAPI is not available on this system")
      const { dlopen, FFIType, ptr, toArrayBuffer } = await import("bun:ffi")
      const { symbols } = dlopen("crypt32.dll", {
        CryptUnprotectData: {
          args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr],
          returns: FFIType.bool,
        },
      })
      const { symbols: k32 } = dlopen("kernel32.dll", {
        LocalFree: { args: [FFIType.ptr], returns: FFIType.ptr },
      })
      return (s) => {
        dpapiHeld.data = Buffer.from(s)
        fillDataBlob(dpapiHeld.inBlob, dpapiHeld.data, ptr)
        const ok = globalThis.Bun.native(symbols.CryptUnprotectData, ptr(dpapiHeld.inBlob), null, null, null, null, 0, ptr(dpapiHeld.outBlob))
        const out = ok ? readDataBlob(dpapiHeld.outBlob, toArrayBuffer, k32.LocalFree) : null
        dpapiHeld.data = null
        if (!ok) throw new Error("CryptUnprotectData failed")
        if (!out) throw new Error("CryptUnprotectData returned nothing")
        return out
      }
    })().catch((e) => {
      // 没有 FFI 的宿主之后仍可能装上（别的宿主加载本模块），失败不缓存。
      dpapiPromise = null
      throw new Error(`Windows DPAPI is not available: ${e?.message ?? e}`)
    })
  }
  const unprotect = await dpapiPromise
  return unprotect(sealed)
}

/**
 * 解封 Desktop 的 DPAPI 钥匙：接受注入的 `dpapi(bytes)`（默认走 Bun 的
 * `globalThis.Bun.native` 调 CryptUnprotectData，失败抛错），返回 32 字节 Uint8Array。
 */
export async function unsealDpapiKey(sealedBytes, dpapi) {
  const unprotect = dpapi ?? defaultDpapi
  let out = unprotect(sealedBytes)
  if (out && typeof out.then === "function") out = await out
  if (!out) throw new Error("DPAPI unseal returned no key")
  return out instanceof Uint8Array ? out : Uint8Array.from(out)
}

/**
 * 把解密后的 Desktop session（`{session: {...}}`）归一成凭据：
 * `{ access_key_id, secret_access_key, security_token, expires_at, session_id?, station }`。
 * `stationType:"HC"` → mainland，其它 → international。没有可用登录返回 `{ reason }`。
 */
export function desktopCredentialFromSession(stored) {
  const session = asRecord(asRecord(stored).session)
  const ak = firstOf(session.accessKey)
  const sk = firstOf(session.secretKey)
  const token = firstOf(session.securityToken)
  if (!ak || !sk || !token) return { reason: "CodeArts Desktop is not signed in on this machine (its stored sign-in has no credential)" }
  const domainId = firstOf(String(session.domainId ?? ""))
  if (!domainId) return { reason: "CodeArts Desktop's stored sign-in names no account (domainId)" }
  const station = desktopStationOf(session.stationType)
  const expires = vendorDate(session.expiresAt)
  const sessionId = firstOf(session.sessionId, session.session_id, session.id)
  return {
    cred: {
      access_key_id: ak,
      secret_access_key: sk,
      security_token: token,
      ...(expires ? { expires_at: new Date(expires).toISOString() } : {}),
      ...(sessionId ? { session_id: sessionId } : {}),
      domain_id: domainId,
      user_id: domainId,
      station,
      source: DESKTOP_SOURCE,
    },
    station,
  }
}

/** 默认的文件读取（可被 `readDesktopCredential` 的 `readFile` 注入替换）。 */
function defaultReadFile(file, encoding) {
  return readFileSync(file, encoding)
}

/**
 * 从 Desktop 的 `dir` 读登录：读 `Local State` → 取 `os_crypt.encrypted_key` →
 * 验 `DPAPI` 前缀 → 解钥匙 → 读 `secretStorage\*.enc`（按 mtime 新到旧）→ 解密 →
 * `desktopCredentialFromSession`。成功返回 `{ cred, station }`；任何一步失败返回
 * `{ reason, missing? }`。绝不写文件、绝不花 refresh token。
 */
export async function readDesktopCredential(dir, { dpapi, readFile = defaultReadFile } = {}) {
  const fail = (reason, missing) => ({ reason, ...(missing ? { missing: true } : {}) })
  if (!dir) return fail("there is no place to look for the CodeArts Desktop on this system", true)
  const statePath = join(dir, "Local State")
  let state
  try {
    const st = statSync(statePath)
    if (!st.isFile() || st.size === 0 || st.size > DESKTOP_FILE_MAX_BYTES) {
      return fail("CodeArts Desktop's Local State could not be read")
    }
    state = safeJson(readFile(statePath, "utf8"))
  } catch (e) {
    return fail(
      e?.code === "ENOENT" ? "CodeArts Desktop is not installed or not signed in on this machine" : "CodeArts Desktop's Local State could not be read",
      e?.code === "ENOENT",
    )
  }
  const sealed = firstOf(asRecord(state?.os_crypt).encrypted_key)
  const blob = sealed ? Buffer.from(sealed, "base64") : null
  if (!blob || blob.length <= 5 || blob.subarray(0, 5).toString("latin1") !== "DPAPI") {
    return fail("CodeArts Desktop's stored sign-in is not in the DPAPI form this plugin reads")
  }
  let key
  try {
    key = await unsealDpapiKey(blob.subarray(5), dpapi)
  } catch {
    return fail("CodeArts Desktop's stored sign-in could not be opened (Windows DPAPI)")
  }
  if (!(key instanceof Uint8Array) || key.length !== 32) {
    return fail("CodeArts Desktop's stored sign-in could not be opened")
  }

  const secretDir = join(dir, "secretStorage")
  let names
  try {
    names = readdirSync(secretDir).filter((n) => n.endsWith(".enc"))
  } catch {
    return fail("CodeArts Desktop is not signed in on this machine")
  }
  // Desktop 自己续期时会重写它那一条，所以最新的文件最可能是；文件名是本插件不认识
  // 的键名哈希，所以由内容决定：只有一份完整凭据才结束搜索，其余跳过。同一时刻写出的
  // 文件按名字排序，顺序不依赖目录遍历。
  const files = names
    .map((name) => {
      const file = join(secretDir, name)
      let mtime = 0
      try {
        mtime = statSync(file).mtimeMs
      } catch {
        // 读不到的后面读时会跳过
      }
      return { file, mtime }
    })
    .sort((a, b) => b.mtime - a.mtime || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
  for (const { file } of files) {
    try {
      const st = statSync(file)
      if (!st.isFile() || st.size === 0 || st.size > DESKTOP_FILE_MAX_BYTES) continue
      const stored = decryptElectronSafeStorage(readFile(file, "utf8").trim(), key)
      const got = desktopCredentialFromSession(stored)
      if (got.cred) return got
    } catch {
      // 不是 session 存储，或读不了：试下一个
    }
  }
  return fail("CodeArts Desktop is not signed in on this machine (its stored sign-in has no credential)")
}

// ═══ 字节变化才重读的缓存器 ══════════════════════════════════════════

/** 文件字节的摘要："" 表示文件不存在，null 表示读不出（不当作未变化）。 */
function fileDigest(file) {
  let fd
  try {
    fd = openSync(file, "r")
  } catch (e) {
    return e?.code === "ENOENT" ? "" : null
  }
  try {
    const hash = createHash("sha1")
    const buf = Buffer.allocUnsafe(1 << 20)
    let total = 0
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null)
      if (n === 0) break
      total += n
      if (total > 64 * 1024 * 1024) return null
      hash.update(n === buf.length ? buf : buf.subarray(0, n))
    }
    return `${total}:${hash.digest("hex")}`
  } catch {
    return null
  } finally {
    try { closeSync(fd) } catch { /* 已关闭 */ }
  }
}

/**
 * 文件字节变化才重读的缓存器：返回一个 async 读取函数，仅读、幂等。
 * 指纹来源二选一：
 * - 显式 `stampFn()`（或 `{ stamp }`）给出当前摘要（测试注入用）；
 * - 未给时，若 `readFn.files` 列出文件路径，就直接对这些文件的字节做摘要。
 * 指纹不变直接返回上次结果，不重读；指纹为空（未知/读不出）时每次都重读。
 */
export function readerFor(readFn, stampOrOptions) {
  const stampFn = typeof stampOrOptions === "function"
    ? stampOrOptions
    : typeof stampOrOptions?.stamp === "function"
      ? stampOrOptions.stamp
      : Array.isArray(readFn?.files)
        ? () => {
            let s = ""
            for (const f of readFn.files) {
              const d = fileDigest(f)
              if (d === null) return ""
              s += (s ? "|" : "") + d
            }
            return s
          }
        : () => ""
  let last = null
  return async () => {
    let stamp = ""
    try {
      stamp = await maybeAwait(stampFn())
    } catch {
      stamp = ""
    }
    if (stamp && last?.stamp === stamp) return last.result
    const result = await readFn()
    last = stamp ? { stamp, result } : null
    return result
  }
}
