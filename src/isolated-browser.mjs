// src/isolated-browser.mjs —— 一次性浏览器配置打开 OAuth 登录
// 目的：添加第二个华为云账号时，日常浏览器的 SSO cookie 会把登录直接带回旧账号。
// 这里每次生成临时 --user-data-dir，只开子进程、只访问授权链接，回调结束后清理；
// 不开调试端口、不读/写用户浏览器配置、不持久化 cookie。
import { execFile, execFileSync, spawn } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

function chromeCandidates() {
  const pf = process.env.ProgramFiles || "C:\\Program Files"
  const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)"
  const local = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local")
  return [
    join(pf, "Google", "Chrome", "Application", "chrome.exe"),
    join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
    join(local, "Google", "Chrome", "Application", "chrome.exe"),
    join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
    join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  ]
}

export function findBrowser() {
  const local = chromeCandidates().find((p) => existsSync(p))
  if (local) return local
  for (const bin of ["google-chrome", "chromium", "chromium-browser", "microsoft-edge"]) {
    try {
      const out = execFileSync(process.platform === "win32" ? "where" : "which", [bin], { encoding: "utf8", timeout: 2000 }).trim()
      const first = out.split(/\r?\n/)[0]
      if (first && existsSync(first)) return first
    } catch {
      // 继续找
    }
  }
  return ""
}

/** 打开一次性配置的浏览器；返回 {close(), profile, exe}。找不到浏览器返回 null。 */
export function openIsolatedBrowser(url) {
  const exe = findBrowser()
  if (!exe) return null
  const profile = mkdtempSync(join(tmpdir(), "codearts-oauth-"))
  const args = [
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-extensions",
    String(url),
  ]
  let child
  try {
    child = spawn(exe, args, { detached: true, stdio: "ignore", windowsHide: false })
    child.unref?.()
  } catch {
    try { rmSync(profile, { recursive: true, force: true }) } catch { /* ignore */ }
    return null
  }
  return {
    exe,
    profile,
    close() {
      try {
        if (child?.pid && process.platform === "win32") {
          execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" })
        } else {
          child?.kill("SIGTERM")
        }
      } catch { /* 进程可能已退出 */ }
      setTimeout(() => {
        try { rmSync(profile, { recursive: true, force: true }) } catch { /* ignore */ }
      }, 1500).unref?.()
    },
  }
}
