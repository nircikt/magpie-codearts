# TEST-REPORT.md — v0.5.0 自检报告

运行时间：2026-12-29（Asia/Singapore）
Node：v24.22.3（本机）；CI 矩阵 v22 / v24

## 三道门禁

| 门禁 | 命令 | 结果 |
|---|---|---|
| 交付自检 | `node scripts/check.mjs` | `124 assertions OK` |
| UA 门禁 | `node scripts/check-ua.mjs` | `4 files OK` |
| 单元测试 | `node --test tests/*.test.mjs` | `164 pass / 0 fail / 0 skip` |
| 只读诊断 | `node scripts/doctor.mjs` | 正常输出（无凭据泄露） |

## 新增覆盖（tests/features.test.mjs，7/7）

1. `decorateModels`：倍率与闲时倍率入名、不重复追加、白名单裁剪、思考档位附加、OfficeAce 独立 provider 去前缀且 `api.id` 同步。
2. `reshapeChatBody`：不支持档位丢弃、`reasoningLevel` 注入、`thinking:disabled` 删除冲突档位。
3. `normalizeCustomBase` / `hostAllowedForStation`：HTTPS + 无用户信息 + 无查询片段、大陆/国际站主机隔离、企业端点白名单。
4. `guardBlocked` / `noteOutcome` / `clearGuard`：连续 429/503 冷却、成功清零。
5. `slotEnter` / `slotLeave` / `slotCount` / `recordLocalUsage` / `localUsageNote`：槽位计数与本机用量落盘。
6. `runDailyInvite`：delivery → generate → confirm 全流程、账本幂等、无活动返回。
7. `maybeSelfUpdate`：未开启仅提示、6h 节流、开启后 pinned `github:nircikt/magpie-codearts#<sha>`、版本一致判 current。

## 覆盖的既有回归（157/157）

签名算法（canonical query / SHA256 / SignedHeaders）、OAuth PKCE+DPoP、STS 一次性 token 救援与代际账本、
签到账本分账号、多账号目录缓存、流看门狗（首帧/空闲/审核帧/空回复）、工具名截断与回填、
OfficeAce V11 签名与 APIG.1009  kept 分类、WAF 403、会话限流 429、12MB 请求体上限等。

## 静态卫生

`check.mjs` 对 `index.mjs` + `src/*.mjs` 断言：无本机绝对路径、无真实 token、无 U+FFFD 乱码、
`refresh` 返回值不带 `type:success`、显式官方 UA、入口仅导出一个工厂函数、面板/locale/文档/脚本齐全。
