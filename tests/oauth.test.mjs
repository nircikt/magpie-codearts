import assert from "node:assert/strict"
import test from "node:test"

import { buildAuthorizeUrl, buildPortalResultUrl, STATIONS } from "../src/oauth.mjs"

test("授权 URL 带 PKCE + port + 官方 IDE 参数", () => {
  const pkce = { codeChallenge: "CHALLENGE" }
  const url = buildAuthorizeUrl(23456, pkce, "TICKET", STATIONS.mainland)
  assert.match(url, /^https:\/\/codearts\.huaweicloud\.com\/portal\/authorize/)
  assert.match(url, /port=23456/)
  assert.match(url, /code_challenge=CHALLENGE/)
  assert.match(url, /code_challenge_method=SHA-256/)
  assert.match(url, /client_id=codearts-agent/)
  assert.match(url, /ticket_id=TICKET/)
})

test("国际站授权 URL 先走 authui/login 再 service 回跳", () => {
  const url = buildAuthorizeUrl(23456, { codeChallenge: "C" }, "T", STATIONS.international)
  assert.match(url, /^https:\/\/auth\.huaweicloud\.com\/authui\/login\?site=intl&/)
  assert.match(url, /service=/)
})

test("回调成功后跳回 portal/login?login_succeed=true（SSO 关键跳转）", () => {
  assert.equal(
    buildPortalResultUrl(true, STATIONS.mainland),
    "https://codearts.huaweicloud.com/portal/login?login_succeed=true&uri_scheme=codearts-agent&locale=zh-cn",
  )
  assert.match(buildPortalResultUrl(false, STATIONS.mainland), /login_succeed=false/)
})
