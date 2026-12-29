import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { decorateModels, officeaceOnlyModels } from "../src/models.mjs"
import { reshapeChatBody } from "../src/chat.mjs"
import { normalizeCustomBase, hostAllowedForStation } from "../src/environments.mjs"
import { guardBlocked, noteOutcome, clearGuard } from "../src/riskguard.mjs"
import { slotEnter, slotLeave, slotCount, recordLocalUsage, readLocalUsage, localUsageNote } from "../src/localusage.mjs"
import { runDailyInvite, __internal as inv } from "../src/invite.mjs"
import { maybeSelfUpdate } from "../src/selfupdate.mjs"

const tmp = mkdtempSync(join(tmpdir(), "codearts-features-"))
process.env.MAGPIE_CACHE_DIR = tmp
process.env.MAGPIE_CONFIG_DIR = join(tmp, "cfg")
const cred = { access_key_id: "AKTEST0000000000001", secret_access_key: "SKTEST0000000000000000001", security_token: "ST", session_id: "sess-1", expires_at: new Date(Date.now() + 86_400_000).toISOString() }

test("decorateModels：倍率入名、白名单、档位、不动 id", () => {
  const models = {
    "glm-5.3-flash": { id: "glm-5.3-flash", name: "GLM-5.3-Flash", ratio: "x0.18", offPeakRatio: "x0.09", api: { id: "glm-5.3-flash" } },
    "deepseek-v4-pro-0813": { id: "deepseek-v4-pro-0813", name: "DS", ratio: "x0.5" },
    "officeace-glm-5.3": { id: "officeace-glm-5.3", name: "OfficeAce · GLM-5.3 · x0.47", rate: 0.47 },
  }
  const out = decorateModels(models, { showRatios: true, variants: { "glm-5.3-flash": ["low", "high"] } })
  assert.match(out["glm-5.3-flash"].name, /x0\.18（闲时 x0\.09）/)
  assert.deepEqual(out["glm-5.3-flash"].reasoningVariants, ["low", "high"])
  assert.equal(out["glm-5.3-flash"].api.id, "glm-5.3-flash")
  assert.equal(out["officeace-glm-5.3"].name, "OfficeAce · GLM-5.3 · x0.47", "已含倍率不重复追加")
  const wl = decorateModels(models, { showRatios: true, whitelist: "glm-5.3-flash,officeace-glm-5.3" })
  assert.deepEqual(Object.keys(wl).sort(), ["glm-5.3-flash", "officeace-glm-5.3"])
  const off = decorateModels(models, { showRatios: false })
  assert.equal(off["glm-5.3-flash"].name, "GLM-5.3-Flash")
  const oa = officeaceOnlyModels(out)
  assert.deepEqual(Object.keys(oa), ["glm-5.3"])
  assert.equal(oa["glm-5.3"].id, "glm-5.3")
  assert.equal(oa["glm-5.3"].api.id, "glm-5.3")
})

test("reshapeChatBody：档位过滤 + reasoningLevel + disabled 冲突", () => {
  const base = { model: "glm-5.3-flash", messages: [{ role: "user", content: "hi" }] }
  const bad = reshapeChatBody({ ...base, reasoning_effort: "medium" }, { thinking: true, variants: { "glm-5.3-flash": ["low", "high"] } })
  assert.equal("reasoning_effort" in bad.body, false, "不支持档位丢弃")
  assert.deepEqual(bad.body.thinking, { type: "enabled" })
  const ok = reshapeChatBody(base, { thinking: true, level: "high", variants: { "glm-5.3-flash": ["low", "high"] } })
  assert.equal(ok.body.reasoning_effort, "high")
  const none = reshapeChatBody(base, { thinking: true, level: "medium", variants: { "glm-5.3-flash": ["low", "high"] } })
  assert.equal("reasoning_effort" in none.body, false, "level 不支持则不注入")
  const disabled = reshapeChatBody({ ...base, thinking: { type: "disabled" }, reasoning_effort: "high" }, { thinking: true })
  assert.equal("reasoning_effort" in disabled.body, false)
})

test("环境校验：只放行 HTTPS 官方域与企业端点", () => {
  assert.equal(normalizeCustomBase("http://corp.example.com"), "")
  assert.equal(normalizeCustomBase("https://user:pass@corp.example.com"), "")
  assert.equal(normalizeCustomBase("https://corp.example.com/api?x=1"), "")
  assert.equal(normalizeCustomBase("https://corp.example.com/api/"), "https://corp.example.com/api")
  assert.equal(normalizeCustomBase("https://corp.example.com/"), "https://corp.example.com")
  assert.equal(hostAllowedForStation("https://snap-access.cn-north-4.myhuaweicloud.com/x", "mainland"), true)
  assert.equal(hostAllowedForStation("https://snap-access.ap-southeast-1.myhuaweicloud.com/x", "mainland"), false)
  assert.equal(hostAllowedForStation("https://snap-access.ap-southeast-1.myhuaweicloud.com/x", "international"), true)
  assert.equal(hostAllowedForStation("https://corp.example.com/api/x", "mainland", "https://corp.example.com/api"), true)
  assert.equal(hostAllowedForStation("https://evil.example.com/x", "mainland", "https://corp.example.com/api"), false)
})

test("护栏：连续错误进入冷却，成功清零", () => {
  clearGuard(cred)
  assert.equal(guardBlocked(cred), 0)
  for (let i = 0; i < 8; i++) noteOutcome(cred, 503, { enabled: true })
  assert.ok(guardBlocked(cred) > 0, "连续 5xx 应进入冷却")
  noteOutcome(cred, 200, { enabled: true })
  assert.equal(guardBlocked(cred), 0, "成功后清零")
  for (let i = 0; i < 8; i++) noteOutcome(cred, 429, { enabled: true })
  assert.ok(guardBlocked(cred) > 0, "连续 429 也应进入冷却")
  clearGuard(cred)
})

test("本机用量与槽位统计", () => {
  const before = slotCount(cred)
  const slot = slotEnter(cred)
  assert.equal(slotCount(cred), before + 1)
  slotLeave(cred, slot)
  assert.equal(slotCount(cred), before)
  recordLocalUsage(cred, { model: "glm-5.3-flash", promptTokens: 100, completionTokens: 50, status: 200 })
  const rows = readLocalUsage().rows
  const last = rows.at(-1)
  assert.equal(last.account, "sess-1")
  assert.equal(last.prompt, 100)
  assert.equal(last.completion, 50)
  assert.match(localUsageNote(cred), /本机今日 1 次/)
})

test("自动邀请：generate → confirm 全流程写账本，当天不重复", async () => {
  const calls = []
  const fetcher = async (url, init) => {
    calls.push(`${init.method} ${url}`)
    if (url.includes("/v1/ops/delivery")) return Response.json({ data: { list: [{ campaignId: "camp-1", type: "INVITE_USER" }] } })
    if (url.includes("/v1/ops/invite/generate")) return Response.json({ data: { inviteUrl: "https://x/invite?code=ABC123", inviteCode: "ABC123" } })
    if (url.includes("/v1/ops/invite/confirm-by-code")) return Response.json({ message: "邀请成功" })
    return Response.json({}, { status: 404 })
  }
  const r1 = await runDailyInvite(cred, fetcher, { auto: true })
  assert.equal(r1.ok, true, r1.message)
  assert.equal(calls.length, 3)
  assert.ok(calls[2].includes("inviteCode=ABC123"))
  const r2 = await runDailyInvite(cred, fetcher, { auto: true })
  assert.equal(r2.message, "今日已自动邀请")
  assert.equal(calls.length, 3, "当天不重复请求")
  assert.ok(inv.ledgerFile(cred).includes("codearts-invites-"))
  const r3 = await runDailyInvite(cred, async () => Response.json({ data: { list: [] } }), { auto: false })
  assert.equal(r3.message, "当前没有邀请活动")
})

test("自更新：未开启只提示、节流、开启后 pinned 安装", async () => {
  const calls = []
  const fetcher = async () => Response.json({ sha: "abcdef1234567890" })
  const r0 = await maybeSelfUpdate({ enabled: false, current: "0000000", fetcher, now: 1_000 })
  assert.equal(r0.status, "available")
  const r0b = await maybeSelfUpdate({ enabled: false, current: "0000000", fetcher, now: 2_000 })
  assert.equal(r0b.status, "skipped", "6h 内节流")
  const runner = async (spec) => { calls.push(spec); return true }
  const r1 = await maybeSelfUpdate({ enabled: true, current: "0000000", fetcher, runner, now: 7 * 3600_000 })
  assert.equal(r1.status, "updated")
  assert.equal(calls[0], "github:nircikt/magpie-codearts#abcdef1234567890")
  const r2 = await maybeSelfUpdate({ enabled: false, current: "abcdef1", fetcher, now: 20 * 3600_000 })
  assert.equal(r2.status, "current")
})

test.after(() => {
  try { rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
})
