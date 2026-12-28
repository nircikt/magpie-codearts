import assert from "node:assert/strict"
import test from "node:test"
import { createCipheriv, randomBytes } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

import {
  desktopCredentialFromSession,
  desktopStorePath,
  decryptElectronSafeStorage,
  ideStatePath,
  readDesktopCredential,
  readIdeCredential,
  readerFor,
  unsealDpapiKey,
} from "../src/localsignin.mjs"

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "codearts-ls-"))
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* 尽力而为 */ }
  })
  return dir
}

/** 构造一个 Electron safeStorage 的 v10 blob（base64）。 */
function makeV10Blob(key, obj) {
  const nonce = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", key, nonce)
  const plain = Buffer.from(JSON.stringify(obj), "utf8")
  const enc = Buffer.concat([cipher.update(plain), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([Buffer.from("v10", "latin1"), nonce, enc, tag]).toString("base64")
}

const IDE_ORIGIN = {
  accessKey: "AKIDTEST",
  secretKey: "SKTEST",
  securityToken: "TOKTEST",
  domainId: "domain-123",
  expiresAt: "2030-01-01 00:00:00",
  stationType: "mainland",
}

// ═══ 三平台路径 ════════════════════════════════════════════════════

test("ideStatePath：win32 走 %APPDATA%", () => {
  const p = ideStatePath("win32", { APPDATA: "C:\\Users\\x\\AppData\\Roaming" }, "C:\\Users\\x")
  assert.equal(p, "C:\\Users\\x\\AppData\\Roaming\\codearts-agent\\User\\globalStorage\\state.vscdb")
})

test("ideStatePath：darwin 走 ~/Library/Application Support", () => {
  const p = ideStatePath("darwin", {}, "/home/u")
  assert.equal(p, "/home/u/Library/Application Support/codearts-agent/User/globalStorage/state.vscdb")
})

test("ideStatePath：Linux 走 $XDG_CONFIG_HOME（绝对值）", () => {
  const p = ideStatePath("linux", { XDG_CONFIG_HOME: "/etc/xdg" }, "/home/u")
  assert.equal(p, "/etc/xdg/codearts-agent/User/globalStorage/state.vscdb")
})

test("ideStatePath：Linux 相对 XDG_CONFIG_HOME 忽略，退回 ~/.config", () => {
  const p = ideStatePath("linux", { XDG_CONFIG_HOME: "rel/path" }, "/home/u")
  assert.equal(p, "/home/u/.config/codearts-agent/User/globalStorage/state.vscdb")
})

test("ideStatePath：MAGPIE_CODEARTS_IDE_STATE 优先", () => {
  const p = ideStatePath("win32", { APPDATA: "C:\\Roaming", MAGPIE_CODEARTS_IDE_STATE: "D:\\custom\\state.vscdb" }, "C:\\Users\\x")
  assert.equal(p, "D:\\custom\\state.vscdb")
})

test("desktopStorePath：win32 返回 %APPDATA%\\codearts，其它平台空串", () => {
  assert.equal(desktopStorePath({ APPDATA: "C:\\Users\\x\\AppData\\Roaming" }, "win32"), "C:\\Users\\x\\AppData\\Roaming\\codearts")
  assert.equal(desktopStorePath({ APPDATA: "C:\\Users\\x\\AppData\\Roaming" }, "darwin"), "")
  assert.equal(desktopStorePath({ APPDATA: "C:\\Users\\x\\AppData\\Roaming" }, "linux"), "")
  assert.equal(desktopStorePath({}, "win32"), "")
})

// ═══ IDE 读取：缺失 / 半写 / 无凭据 / 成功 ═══════════════════════════

test("readIdeCredential：文件不存在 → missing", async (t) => {
  const dir = tempDir(t)
  const res = await readIdeCredential(join(dir, "nope.vscdb"), { query: () => null })
  assert.equal(res.missing, true)
  assert.match(res.reason, /not installed or not signed in/)
})

test("readIdeCredential：空文件（半写）→ reason，非 missing", async (t) => {
  const dir = tempDir(t)
  const file = join(dir, "state.vscdb")
  writeFileSync(file, "")
  const res = await readIdeCredential(file, { query: () => null })
  assert.equal(res.missing, undefined)
  assert.match(res.reason, /could not be read/)
})

test("readIdeCredential：凭据不全 → reason（不含密钥）", async (t) => {
  const dir = tempDir(t)
  const file = join(dir, "state.vscdb")
  writeFileSync(file, "x")
  const value = JSON.stringify({ userInfoKey: { originData: JSON.stringify({ accessKey: "AK", domainId: "d" }) } })
  const res = await readIdeCredential(file, { query: () => value })
  assert.equal(res.cred, undefined)
  assert.match(res.reason, /no credential/)
  assert.doesNotMatch(res.reason, /SKTEST|AKIDTEST|TOKTEST/)
})

test("readIdeCredential：成功 → { cred, station }，且不写原文件、清掉副本", async (t) => {
  const dir = tempDir(t)
  const file = join(dir, "state.vscdb")
  const before = Buffer.from("original-bytes")
  writeFileSync(file, before)
  const copyDir = join(dir, "copy")
  mkdirSync(copyDir, { recursive: true })
  const value = JSON.stringify({ userInfoKey: { originData: JSON.stringify(IDE_ORIGIN) } })
  const res = await readIdeCredential(file, { copyDir, query: (dbFile) => { assert.ok(existsSync(dbFile)); return value } })
  assert.equal(res.station, "mainland")
  assert.equal(res.cred.access_key_id, "AKIDTEST")
  assert.equal(res.cred.secret_access_key, "SKTEST")
  assert.equal(res.cred.security_token, "TOKTEST")
  assert.equal(res.cred.domain_id, "domain-123")
  assert.equal(res.cred.source, "codearts-agent-ide")
  // 原文件未被改动
  assert.equal(readFileSync(file, "utf8"), "original-bytes")
  // 副本已清理
  assert.deepEqual(readdirSync(copyDir), [])
})

test("readIdeCredential：连同 -wal 一起拷贝（副本里有 -wal）", async (t) => {
  const dir = tempDir(t)
  const file = join(dir, "state.vscdb")
  writeFileSync(file, "main")
  writeFileSync(file + "-wal", "wal-bytes")
  const value = JSON.stringify({ userInfoKey: { originData: JSON.stringify(IDE_ORIGIN) } })
  const res = await readIdeCredential(file, {
    query: (dbFile) => { assert.ok(existsSync(dbFile + "-wal")); return value },
  })
  assert.equal(res.cred.access_key_id, "AKIDTEST")
})

// ═══ Desktop：DPAPI 前缀 / AES-GCM / 字段归一 ═══════════════════════════

test("decryptElectronSafeStorage：v10 + AES-256-GCM 往返", () => {
  const key = randomBytes(32)
  const obj = { session: { accessKey: "AK", secretKey: "SK", securityToken: "T", domainId: "d" } }
  const blob = makeV10Blob(key, obj)
  const out = decryptElectronSafeStorage(blob, key)
  assert.deepEqual(out, obj)
})

test("decryptElectronSafeStorage：非 v10 前缀抛错", () => {
  const key = randomBytes(32)
  const bad = Buffer.concat([Buffer.from("v11", "latin1"), randomBytes(40)]).toString("base64")
  assert.throws(() => decryptElectronSafeStorage(bad, key), /not a v10 blob/)
})

test("desktopCredentialFromSession：HC → mainland，字段归一", () => {
  const stored = {
    session: {
      accessKey: "AKIDD",
      secretKey: "SKD",
      securityToken: "TOKD",
      domainId: "dom-9",
      expiresAt: Date.now() + 1e9,
      stationType: "HC",
      sessionId: "sess-1",
    },
  }
  const { cred, station } = desktopCredentialFromSession(stored)
  assert.equal(station, "mainland")
  assert.equal(cred.access_key_id, "AKIDD")
  assert.equal(cred.secret_access_key, "SKD")
  assert.equal(cred.security_token, "TOKD")
  assert.equal(cred.session_id, "sess-1")
  assert.equal(cred.domain_id, "dom-9")
  assert.equal(cred.station, "mainland")
  assert.equal(cred.source, "codearts-desktop")
  assert.ok(cred.expires_at)
})

test("desktopCredentialFromSession：非 HC → international", () => {
  const stored = { session: { accessKey: "AK", secretKey: "SK", securityToken: "T", domainId: "d", stationType: "INTL" } }
  const { cred, station } = desktopCredentialFromSession(stored)
  assert.equal(station, "international")
  assert.equal(cred.station, "international")
})

test("desktopCredentialFromSession：缺凭据 → reason", () => {
  const res = desktopCredentialFromSession({ session: { accessKey: "AK" } })
  assert.equal(res.cred, undefined)
  assert.match(res.reason, /no credential/)
})

test("unsealDpapiKey：注入 dpapi 返回 32 字节", async () => {
  const key = randomBytes(32)
  const out = await unsealDpapiKey(randomBytes(16), () => key)
  assert.ok(out instanceof Uint8Array)
  assert.equal(out.length, 32)
  assert.deepEqual(out, key)
})

test("unsealDpapiKey：注入 dpapi 抛错 → 向上抛", async () => {
  await assert.rejects(() => unsealDpapiKey(randomBytes(16), () => { throw new Error("boom") }), /boom/)
})

test("readDesktopCredential：Local State 不存在 → missing", async (t) => {
  const dir = tempDir(t)
  const res = await readDesktopCredential(dir, { dpapi: () => randomBytes(32) })
  assert.equal(res.missing, true)
  assert.match(res.reason, /not installed or not signed in/)
})

test("readDesktopCredential：非 DPAPI 前缀 → reason", async (t) => {
  const dir = tempDir(t)
  writeFileSync(join(dir, "Local State"), JSON.stringify({ os_crypt: { encrypted_key: Buffer.from("v10notdpapi").toString("base64") } }))
  const res = await readDesktopCredential(dir, { dpapi: () => randomBytes(32) })
  assert.equal(res.missing, undefined)
  assert.match(res.reason, /not in the DPAPI form/)
})

test("readDesktopCredential：成功（注入 dpapi + 真实 .enc）", async (t) => {
  const dir = tempDir(t)
  const key = randomBytes(32)
  const session = {
    session: {
      accessKey: "AKIDD",
      secretKey: "SKD",
      securityToken: "TOKD",
      domainId: "dom-9",
      expiresAt: Date.now() + 1e9,
      stationType: "HC",
    },
  }
  writeFileSync(join(dir, "Local State"), JSON.stringify({ os_crypt: { encrypted_key: Buffer.concat([Buffer.from("DPAPI", "latin1"), randomBytes(32)]).toString("base64") } }))
  const secretDir = join(dir, "secretStorage")
  mkdirSync(secretDir, { recursive: true })
  writeFileSync(join(secretDir, "abc.enc"), makeV10Blob(key, session))
  const res = await readDesktopCredential(dir, { dpapi: () => key })
  assert.equal(res.station, "mainland")
  assert.equal(res.cred.access_key_id, "AKIDD")
  assert.equal(res.cred.secret_access_key, "SKD")
  assert.equal(res.cred.security_token, "TOKD")
  assert.equal(res.cred.domain_id, "dom-9")
})

// ═══ readerFor：字节不变不重读 ════════════════════════════════════════

test("readerFor：指纹不变不重读，变了才重读", async () => {
  let calls = 0
  const readFn = async () => { calls++; return `r${calls}` }
  let stamp = "s1"
  const reader = readerFor(readFn, () => stamp)
  const a = await reader()
  const b = await reader()
  assert.equal(calls, 1)
  assert.equal(a, b)
  stamp = "s2"
  const c = await reader()
  assert.equal(calls, 2)
  assert.equal(c, "r2")
})

test("readerFor：指纹为空时每次都重读", async () => {
  let calls = 0
  const readFn = async () => { calls++; return calls }
  const reader = readerFor(readFn, () => "")
  await reader()
  await reader()
  assert.equal(calls, 2)
})

test("readerFor：单参调用时按 readFn.files 的真实字节变化重读", async (t) => {
  const dir = tempDir(t)
  const file = join(dir, "state.bin")
  writeFileSync(file, "v1")
  let calls = 0
  const readFn = async () => { calls++; return `r${calls}` }
  readFn.files = [file]
  const reader = readerFor(readFn)
  assert.equal(await reader(), "r1")
  assert.equal(await reader(), "r1")
  assert.equal(calls, 1)
  writeFileSync(file, "v2")
  assert.equal(await reader(), "r2")
  assert.equal(calls, 2)
})

test("readerFor：读函数抛错不被缓存，下次仍重试", async () => {
  let calls = 0
  let fail = true
  const readFn = async () => { calls++; if (fail) throw new Error("x"); return "ok" }
  const reader = readerFor(readFn, () => "st")
  await assert.rejects(() => reader(), /x/)
  fail = false
  const out = await reader()
  assert.equal(out, "ok")
  assert.equal(calls, 2)
})
