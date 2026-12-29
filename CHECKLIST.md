# CHECKLIST.md — 交付核对清单

逐项打勾后才算交付。每项都有对应门禁或测试。

## 契约与 manifest

- [ ] `magpie.providers.codearts` 与 `magpie.providers.officeace` 均声明
- [ ] `magpie.cardActions: true`，`auth.action` 实现 4 个动作（claim_daily / refresh_quota / rescue_credential / doctor）
- [ ] `usage` 在 `cardActions` 时返回 `actions`（恰 4 个）
- [ ] `checkin` 返回 `{outcome, message, until}`，`until` = 北京次日 0 点
- [ ] `magpie.panels` 声明 provider 内联面板（`ui/panel.html` + `_magpie/bridge.js` + `panel.js` + `panel.css`）
- [ ] `magpie.agent` 声明 `./codearts.agent.js`，对象导出 `agent` + `connect`（moejs 单文件、无 import、无 fetch）
- [ ] `magpie.options` 每个开关都有默认值；运行时用 `optBool/optNum/optStr` 兜底

## 登录入口

- [ ] 大陆站浏览器登录（原有）
- [ ] 隔离浏览器加号入口（一次性 `mkdtemp` profile，不开调试端口，不碰日常 profile）
- [ ] 国际站登录（`STATIONS.international`，凭据带 `station:"international"`，只签国际主机）
- [ ] 本机 IDE / Desktop 只读复用（不写原文件、不花 refresh token）
- [ ] 粘贴凭据 JSON
- [ ] 永久 AK/SK（opt-in `permanentAkSk`，默认关；`refresh` 原样保留）

## 请求链路

- [ ] 显式官方 UA（`CHAT_USER_AGENT` / `OA_UA`；`userAgent` 选项可覆盖）
- [ ] 出站主机护栏：`station` 只签本 station 主机 + 合法企业端点
- [ ] 图片输入自动回退视觉模型（`X-CodeArts-Vision-Fallback`）
- [ ] 思考档位按 `/v1/model/thinking-variants` 过滤（不支持档位丢弃防 400）
- [ ] `reasoningLevel` / `thinking` 选项生效；`thinking:disabled` 时删 `reasoning_effort`
- [ ] 首帧/空闲/会话限流/排队预算四个超时均可配置
- [ ] 连续错误本地护栏（`guardEnabled`，429 不重试，成功即清零）
- [ ] OfficeAce 无前缀 id 走独立 provider，`officeace-` 前缀旧目录继续兼容
- [ ] 模型名显示积分倍率（`showRatios`），`modelWhitelist` 可裁剪

## 额度与运营

- [ ] `usage` 并行读取统计/免费余额/OA 积分；附加本机用量与更新提示
- [ ] 签到含 OA 每日奖励；`autoCheckin` 每日首次请求异步触发
- [ ] `autoInvite` 每日一次自动邀请（opt-in，独立账本）
- [ ] `selfUpdate` 仅单包 pinned 安装，6h 节流 + 10min 锁，失败静默，不重启 magpie

## 卫生与门禁

- [ ] `node scripts/check.mjs` 全绿
- [ ] `node scripts/check-ua.mjs` 全绿
- [ ] `node --test tests/*.test.mjs` 全绿
- [ ] 无本机绝对路径、无真 token、无 U+FFFD
- [ ] `CHANGELOG.md`、`README.md`、`SECURITY.md`、`TEST-REPORT.md` 已更新

## 发版

- [ ] `package.json` 版本号递增
- [ ] commit + tag + push + release
- [ ] `magpie plugin add github:nircikt/magpie-codearts#<sha>` 装机并验证
