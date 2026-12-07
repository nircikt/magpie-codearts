import { readFileSync } from "node:fs"
import { join } from "node:path"
import { officeAceCredentialOf, maasBase, basicAuth, maasModels } from "../src/officeace.mjs"

const auth = JSON.parse(readFileSync(join(process.env.USERPROFILE, ".config", "magpie", "plugin-auth.json"), "utf8")).officeace
const cred = officeAceCredentialOf(auth)
console.log("cred:", cred?.access_key_id ? "ok" : "missing", "appKey:", (cred?.model_app_key || "").slice(0, 8), "base:", maasBase(cred))
const authHeader = basicAuth(cred)
console.log("auth header:", authHeader.slice(0, 20) + "...")

const models = await maasModels(cred)
console.log("models:", models ? Object.keys(models).slice(0, 5) : "null")

const res = await fetch(`${maasBase(cred)}/v2/chat/completions`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: authHeader },
  body: JSON.stringify({ model: "glm-5.3-flash", messages: [{ role: "user", content: "只回答两个字：收到" }], max_tokens: 32, stream: false }),
  signal: AbortSignal.timeout(60000),
})
const text = await res.text()
console.log("chat:", res.status, text.slice(0, 300))
