import { readFileSync } from "node:fs"
import { join } from "node:path"
import { credentialOf } from "../src/auth.mjs"
import { readStats } from "../src/api.mjs"

const auth = JSON.parse(readFileSync(join(process.env.USERPROFILE, ".config", "magpie", "plugin-auth.json"), "utf8")).codearts
const cred = credentialOf(auth)
console.log("expires_at:", cred.expires_at)
const stats = await readStats(cred)
console.log("stats ok:", stats !== null)
if (stats) console.log("credit:", stats.get("usageTotalPackageCredit")?.value)
