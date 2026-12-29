// src/i18n.mjs —— 插件用户可见文案的 zh/en 双语（默认 zh）
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const LOCALE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "locale")
const cache = new Map()

function load(lang) {
  const key = lang === "en" ? "en" : "zh"
  if (cache.has(key)) return cache.get(key)
  try {
    const j = JSON.parse(readFileSync(join(LOCALE_DIR, `${key}.json`), "utf8"))
    cache.set(key, j)
    return j
  } catch {
    return {}
  }
}

export function t(key, lang = "zh", vars = {}) {
  const text = load(lang)[key] ?? load("zh")[key] ?? key
  return String(text).replace(/\{(\w+)\}/g, (_, k) => (vars[k] === undefined ? `{${k}}` : String(vars[k])))
}
