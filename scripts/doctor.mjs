// scripts/doctor.mjs —— 只读诊断（不写凭据、不重启 magpie）
import { readFileSync, existsSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const cfg = process.env.MAGPIE_CONFIG_DIR || join(homedir(), ".config", "magpie")
const cache = process.env.MAGPIE_CACHE_DIR || join(homedir(), ".cache", "magpie")
const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8"))

const readJson = (p) => {
  try {
    return JSON.parse(readFileSync(p, "utf8"))
  } catch {
    return null
  }
}

console.log(`magpie-codearts v${pkg.version} — doctor`)
console.log(`config: ${cfg}`)
console.log(`cache:  ${cache}`)

const auth = readJson(join(cfg, "plugin-auth.json"))
if (auth && typeof auth === "object") {
  const entries = Object.entries(auth).filter(([k]) => k === "codearts" || k.startsWith("codearts#"))
  console.log(`accounts: ${entries.length}`)
  for (const [k, v] of entries) {
    let cred = null
    try { cred = typeof v?.access === "string" ? JSON.parse(v.access) : v?.access } catch { /* ignore */ }
    const exp = cred?.expires_at || v?.expires
    const left = exp ? Math.round((Date.parse(exp) - Date.now()) / 60_000) : NaN
    console.log(`  - ${k}: uid=${v?.accountId ?? v?.uid ?? "?"} expires=${exp ?? "?"} (${Number.isFinite(left) ? `${left}min` : "?"}) oa=${Boolean(cred?.model_app_key)}`)
  }
} else {
  console.log("accounts: plugin-auth.json 不可读或无记录")
}

for (const name of [
  "codearts-catalog.json", "codearts-benefit.json", "codearts-unavailable.json",
  "codearts-usage.json", "codearts-maas.json", "codearts-local-usage.json", "codearts-risk-guard.json",
]) {
  const p = join(cache, name)
  if (existsSync(p)) {
    const j = readJson(p)
    const size = statSync(p).size
    const slots = Array.isArray(j?.rows) ? j.rows.length : (j && typeof j === "object" ? Object.keys(j).length : 0)
    console.log(`cache/${name}: ${size}B, ${slots} 槽`)
  }
}

const guard = readJson(join(cache, "codearts-risk-guard.json"))
if (guard) {
  const cooling = Object.entries(guard).filter(([, v]) => Number(v?.until) > Date.now())
  console.log(`risk guard cooling: ${cooling.length}`)
}

const local = readJson(join(cache, "codearts-local-usage.json"))
if (Array.isArray(local?.rows)) {
  const day = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
  const today = local.rows.filter((r) => r.day === day)
  const tokens = today.reduce((n, r) => n + (Number(r.prompt) || 0) + (Number(r.completion) || 0), 0)
  console.log(`local today (${day}): ${today.length} requests, ${tokens} tokens`)
}

console.log("建议：异常时先点卡片「刷新额度与缓存」或「救援最新凭据」；本脚本不修改任何状态。")
