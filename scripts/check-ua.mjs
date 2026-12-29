// scripts/check-ua.mjs —— WAF UA 门禁（TM.00000001 回归防线）
// CodeArts 网关按 User-Agent 判第三方客户端；node/undici 或 magpie/ UA 会吃 403。
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const files = ["src/chat.mjs", "src/officeace.mjs"]
let n = 0
for (const rel of files) {
  const s = readFileSync(join(root, rel), "utf8")
  assert.ok(!/["']user-agent["']\s*[:=]\s*["'](?:magpie\/|node\/|undici)/i.test(s), `${rel} 禁止 magpie/ 或 node/ UA`)
  assert.ok(/CHAT_(?:USER_)?AGENT|OA_UA|user-agent/i.test(s), `${rel} 必须显式声明 UA`)
  n++
}
const index = readFileSync(join(root, "index.mjs"), "utf8")
assert.ok(/userAgent:\s*optStr\(/.test(index), "index.mjs 把 userAgent 选项透传给 sendChat")
assert.ok(!/["']user-agent["']\s*[:,]\s*["'](?:magpie\/|node\/|undici)/i.test(index), "index.mjs 禁止 magpie/ 或 node/ UA")
n += 2
console.log(`check-ua: ${n} files OK`)
