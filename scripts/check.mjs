// scripts/check.mjs —— 交付自检（skill dsh-plugin-dev §8 B2）
// 断言真实源码/manifest，不重抄表达式。跑法：node scripts/check.mjs
import assert from "node:assert/strict"
import { readFileSync, readdirSync, statSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
const mod = await import(pathToFileURL(join(root, "index.mjs")).href)
const { toModelEntry, staticModels } = await import(pathToFileURL(join(root, "src/models.mjs")).href)

let n = 0
const ok = (cond, msg) => { assert.ok(cond, msg); n++ }

// manifest
ok(pkg.type === "module", "type:module")
ok(pkg.main === pkg.exports, "main === exports")
ok(typeof pkg.magpie?.name === "string" && pkg.magpie.name.length > 0, "magpie.name 显示名")
ok(/^data:image\//.test(pkg.magpie?.icon ?? ""), "icon 是 data URI")
ok(pkg.magpie?.maxConcurrency >= 1, "maxConcurrency 声明")
ok(pkg.magpie?.providers?.codearts?.id === "codearts" && pkg.magpie.providers.codearts.name === "CodeArts", "magpie.providers.codearts 声明")
ok(pkg.magpie?.providers?.officeace?.id === "officeace", "magpie.providers.officeace 独立 provider 声明")
ok(pkg.magpie?.cardActions === true, "cardActions 能力声明")
ok(Array.isArray(pkg.magpie?.panels) && pkg.magpie.panels.some((p) => p.slot === "provider"), "provider 面板声明")
ok(typeof pkg.magpie?.options === "object" && Object.keys(pkg.magpie.options).length >= 10, "magpie.options 声明")
ok(typeof pkg.magpie?.agent === "string", "magpie.agent 桥接声明")
ok(pkg.files?.includes("scripts") && pkg.files?.includes("tests") && pkg.files?.includes("CHANGELOG.md"), "files 含 scripts/tests/CHANGELOG")

// 单工厂导出（多导出会被当第二个插件）
const factories = Object.entries(mod).filter(([, v]) => typeof v === "function")
ok(factories.length === 1 && factories[0][0] === "CodeArtsPlugin", "入口只导出一个工厂")

// 装配形状
const plugin = await mod.CodeArtsPlugin({ client: { app: { log: async () => {} } }, magpie: null }, {})
ok(typeof plugin.config === "function", "config()")
ok(plugin.auth?.provider === "codearts", "auth.provider")
ok(typeof plugin.auth?.loader === "function", "auth.loader")
ok(typeof plugin.auth?.usage === "function", "auth.usage")
ok(typeof plugin.auth?.refresh === "function", "auth.refresh（主动续期）")
ok(typeof plugin.auth?.checkin === "function", "auth.checkin")
ok(typeof plugin.auth?.action === "function", "auth.action（卡片操作）")
ok(Array.isArray(plugin.auth?.methods) && plugin.auth.methods.length >= 2, "≥2 登录方式")
ok(plugin.auth.methods.some((m) => m.label?.includes("隔离浏览器")), "隔离浏览器加号入口")
ok(plugin.auth.methods.some((m) => m.label?.includes("国际站")), "国际站登录入口")
ok(typeof plugin.provider?.models === "function", "provider.models")
ok(plugin.provider?.id === "codearts", "provider id 不变（凭据按 id 存）")

// 未登录也给静态模型
const cfg = {}
plugin.config(cfg)
ok(Object.keys(cfg.provider.codearts.models).length > 0, "config 未登录给静态模型")
ok(Object.keys(cfg.provider.officeace?.models ?? {}).length > 0, "config 未登录给 OfficeAce 独立 provider 静态模型")
ok(Object.keys(cfg.provider.officeace.models).every((id) => !id.startsWith("officeace-")), "OfficeAce 独立 provider 模型 id 无前缀")

// 模型字段三处拼写 + 五类布尔
const e = toModelEntry({ id: "x", name: "X", context: 100, output: 10, free: true })
ok(e.tool_call === true && e.toolcall === true, "tool_call 与 toolcall 都写")
ok(e.free === true, "free 来自厂商声明")
for (const k of ["text", "image", "audio", "video", "pdf"]) {
  ok(typeof e.capabilities.input[k] === "boolean" && typeof e.capabilities.output[k] === "boolean", `capabilities 五类布尔 ${k}`)
}
ok(Array.isArray(e.modalities.input) && Array.isArray(e.modalities.output), "config 形态 modalities 数组")
ok(Object.keys(staticModels()).length > 0, "静态目录非空")

// 源码卫生：无本机绝对路径 / 无真 token / refresh 不带 type:success
const files = []
const walk = (d) => {
  for (const f of readdirSync(d)) {
    const p = join(d, f)
    if (statSync(p).isDirectory()) { if (f !== "node_modules" && f !== ".git") walk(p) }
    else if (/\.(mjs|js|json|md)$/.test(f)) files.push(p)
  }
}
walk(join(root, "src"))
files.push(join(root, "index.mjs"))
for (const f of files) {
  const s = readFileSync(f, "utf8")
  ok(!/C:\\Users\\|D:\\DSH|\/Users\/[a-z]/i.test(s), `无本机路径 ${f}`)
  ok(!/sk-[A-Za-z0-9]{20,}|AKID[A-Za-z0-9]{16,}/.test(s), `无真 token ${f}`)
  ok(!s.includes("\uFFFD"), `无 U+FFFD 乱码 ${f}`)
}
const idx = readFileSync(join(root, "index.mjs"), "utf8")
const refreshBody = idx.slice(idx.indexOf("async refresh("), idx.indexOf("methods:"))
ok(!/type:\s*"success"/.test(refreshBody), "refresh 返回值不带 type:success")

// 卡片操作恰 4 个（宿主硬截前 4 个）
const withCards = await mod.CodeArtsPlugin({ client: { app: { log: async () => {} } }, magpie: { cardActions: true } }, {})
const usageShape = await withCards.auth.usage(async () => ({ type: "api", key: "" }))
ok(Array.isArray(usageShape.actions) && usageShape.actions.length === 4, "usage.actions 恰 4 个")
ok(["claim_daily", "refresh_quota", "rescue_credential", "doctor"].every((id) => usageShape.actions.some((a) => a.id === id)), "4 个动作 id 齐全")

// UA 门禁：WAF 按 UA 判第三方客户端，必须显式固定官方 UA
for (const rel of ["src/chat.mjs", "src/officeace.mjs"]) {
  const s = readFileSync(join(root, rel), "utf8")
  ok(/["']user-agent["']\s*[:,]/.test(s), `${rel} 显式设置 user-agent`)
  ok(!/["']user-agent["']\s*:\s*["']magpie\//i.test(s), `${rel} 无 magpie/ UA`)
}
ok(!/user-agent["']?\s*[:,]\s*["']node\//i.test(idx), "入口无 node/ UA")

// agent 桥接文件必须是对象导出（不是函数，避免被当第二个插件工厂）
const agentMod = await import(pathToFileURL(join(root, "codearts.agent.js")).href)
ok(agentMod.agent && typeof agentMod.agent === "object" && typeof agentMod.connect === "function", "codearts.agent.js 对象导出 + connect")

// 面板与 locale 文件必须真实存在
for (const rel of ["ui/panel.html", "ui/panel.js", "ui/panel.css", "locale/zh.json", "locale/en.json", "AGENTS.md", "CHECKLIST.md", "scripts/check-ua.mjs", "scripts/doctor.mjs"]) {
  ok(readFileSync(join(root, rel), "utf8").length > 0, `交付文件存在 ${rel}`)
}

console.log(`check: ${n} assertions OK`)
