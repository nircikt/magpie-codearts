import { readFileSync } from "node:fs"
import { join } from "node:path"
import { credentialOf } from "../src/auth.mjs"
import { readStats } from "../src/api.mjs"

const j = JSON.parse(readFileSync(join(process.env.USERPROFILE, ".config", "magpie", "plugin-auth.json"), "utf8"))
for (const k of Object.keys(j).filter((x) => x.startsWith("codearts"))) {
  const cred = credentialOf(j[k])
  if (!cred) {
    console.log(k, "NO CRED")
    continue
  }
  const stats = await readStats(cred).catch(() => null)
  console.log(k, "cred OK, stats:", stats ? stats.get("usageTotalPackageCredit")?.value : "FAIL")
}
