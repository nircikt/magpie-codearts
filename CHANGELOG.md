# 更新记录

## 0.5.1 — 2026-12-30

**修复「额度卡片 积分读数异常（统计接口无响应）/ 聊天报 CodeArts 登录已失效」的根因：旧备份凭据冒充「新一代」反复救回过期 token。**

- 根因（0.3.17 引入，0.3.18 / 0.5.0 未修）：
  - `credentialOf()` 的 `KEYS` 不含 `rotation_seq`，读回的账号记录永远丢代数；
  - `validRescue()` 只在「双方都有 rotation_seq」时才比较，两枚都没有时无条件 `return true`；
  - `authoritativeCredential()` 会把 `plugin-auth.json.bak*` 里同 `session_id` 的旧备份当成权威代返回，
    与当前代同为「无 seq」→ 旧代（expires_at 更早）被当成合法救援 → `refreshOnce` 返回 `reused:true` 的过期凭据且**不打 STS**；
  - loader 把救援结果写回 `plugin-auth.json` → 旧 security_token 继续上网关 → `APIG.0602 the security token has expired`（400）
    → 被包装成 `CodeArts 登录已失效` 401 → 宿主标 lapsed → `usage()` 拿过期 token 调统计接口读不到 → 卡片「CodeArts 积分读数异常（统计接口无响应）」。每次续期都在旧备份之间来回「救」，越修越坏。
- 修复：
  - `KEYS` 补 `rotation_seq`，代际随凭据持久化；
  - `validRescue` / `newerGeneration` 改为**严格判新**：有 seq 比 seq；只有一方有 seq 时按 expires_at 判（当前方有 seq 的旧代直接拒绝）；都无 seq 时必须 `expires_at` 严格更晚才算救援，旧备份再也冒充不了新一代；
  - 新增 `renewUsable()`：`refreshOnce` 从耐用账本救回的可能是「最新代但 access 已过期」，此时拿它的 refresh_token 再向 STS 真换发一次（最多 2 跳），
    loader 被动续期、`auth.refresh`、OfficeAce 续期、`rescue_credential` 动作全部改走它；账号库被旧凭据污染时首次请求即可自愈，无需重新登录。
- 测试：`tests/refresh-durability.test.mjs` 新增 3 条回归（旧备份不得冒充救援、污染记录经账本救回并继续换发、`auth.refresh` 自愈为可用凭据）；
  修 `tests/audit.test.mjs` / `tests/chat-errors.test.mjs` 在 Node 22 下因 unref 看门狗定时器事件循环先排空导致的 `cancelledByParent`；
  全量 **167/167 通过**，check **124 assertions OK**，UA 门禁 **4 files OK**。

## 0.5.0 — 2026-12-29

**对标全网 7 个同类 CodeArts 插件，P0/P1/P2 全量修复：候选路由、思考档位、OfficeAce 独立 provider、隔离加号登录、卡片操作与运营闭环。**

- P0 接入与路由：补 `magpie.providers.officeace` 独立 provider（无前缀模型 id）+ `officeace-` 旧目录兼容；
  `config()` 与 `provider.models()` 在未登录时也返回静态模型；`auth.action` 实现 4 个卡片动作
  （claim_daily / refresh_quota / rescue_credential / doctor），`usage.actions` 恰 4 个；
  `checkin` 补 `until`（北京次日 0 点）与 `checkinActionRequired` 适配；provider 内联面板 + `magpie.agent` 桥接。
- P0 思考与多模态：新增 `/v1/model/thinking-variants` 读取与 10min 缓存；`reshapeChatBody` 按模型支持的档位过滤
  `reasoning_effort`（不支持档位丢弃防 400），支持 `reasoningLevel` 选项；`thinking:disabled` 时删档位字段；
  图片输入自动回退视觉模型并加 `X-CodeArts-Vision-Fallback` 响应头。
- P0 倍率与白名单：`decorateModels` 把倍率/闲时倍率写入模型显示名（不重复追加），`modelWhitelist` 可裁剪目录，
  `showRatios` 可关；动态目录失败 30s TTL、成功 10min TTL + inflight 去重 + 落盘。
- P0 网关护栏与 UA：`src/riskguard.mjs` 连续 429/5xx 8 次进入 5min 冷却、成功即清零；
  `src/localusage.mjs` 逐账号记录本机 token 用量与会话槽位并在 `usage.note` 展示；
  `src/environments.mjs` 校验企业端点与凭据 station 主机放行；`scripts/check-ua.mjs` + CI UA 门禁防止 `magpie/`/`node/` UA 吃 403。
- P1 登录与端点：隔离浏览器加号入口（一次性 `mkdtemp` profile，不开调试端口，不碰日常配置）；
  国际站登录（`STATIONS.international` + `station` 字段）；opt-in 永久 AK/SK；`customBaseUrl` 企业端点；
  首帧/空闲/限流重试/排队四个超时与 `userAgent` 可配置。
- P2 运营与运维：`autoCheckin` 每日首次请求异步签到；`autoInvite` 每日一次自动邀请（独立账本）；
  `selfUpdate` opt-in 单包 pinned 安装（6h 节流 + 10min 锁、失败静默、不重启 magpie）；
  `locale` zh/en 文案；`scripts/doctor.mjs` 只读诊断；`.github/workflows/ci.yml` 三道门禁。
- 测试：新增 `tests/features.test.mjs` 7 条，全量 **164/164 通过**，check **124 assertions OK**，UA 门禁 **4 files OK**。

## 0.3.18 — 2026-12-29

**按 12-28~29 真实运行态（186 条 usage / 135 次 routing）优化审核帧、空回复、缓存 AK 轮换与会话限流等待。**

- 审核帧 `InferHub.ModelArts.81011.403` 在流式 `guardUpstreamStream` 路径补判 `isContentFilter` → `400 + kept`；此前误落 502，2 天造成 85 次 502 与 5 次无效换号重试。
- `applyFrame` 只在 `content`/`reasoning_content`/`tool_calls` 非空时置 `sawContent`；只有 role/finish 的 200 流不再冒充成功（此前日志 45 次「0B 正文」）。
- 目录/benefit/不可用/余额/用量/签到缓存键全部改稳定身份（`session_id` / `accountIdentityOf().id`），按 `until` 清理过期与超 64 槽；benefit 加进程内 inflight 去重。此前 AK 轮换把缓存撑到 32/66 键、828KB，58 次重复 claim+balance。
- 会话限流（`TM.00001041`）在 `fallback=true` 时不再等 `[2,4,6,8,10]s`，立即透传 `429 + Retry-After` 让宿主换号；`sleep` 支持中断，取消立即 499 并移除 abort 监听；重建流式 Response 删除 `content-encoding`/`content-length`。
- 续期稳健性：`auth.refresh` 两处 transient 分支改为 `throw signIn:"kept" + retryAfter:30`（不再误报 renewed 清 lapsed）；耐用账本/current 指针加 `rotation_seq` 代际，同 expiration 也不倒退；OfficeAce 续期写回加 CAS 避免覆盖宿主新代；OAuth pending 按 `ticketId` 校验归属；IDE/Desktop 登录补 `user_id=domain_id` 以稳定身份；签到账本按账号分文件。
- manifest 补 `magpie.providers.codearts`、`files` 纳入 scripts/tests/CHANGELOG；清理 15 处 U+FFFD 乱码；check 增 4 条卫生断言。
- 新增 `tests/optimization-0318.test.mjs` 9 条回归；全量 **157/157 通过**，check **62 assertions OK**。

## 0.3.17 — 2026-12-29

**修复「刷新账本被旧凭据/救援结果倒退」与「400 TM.00001041 被显示成额度用尽」。**

- 根因 1：0.3.13 的 `writeRefreshCache` 在每次救援/复用时无脑重写耐用账本，
  滞后实例的过期或未过期旧凭据会盖掉已轮换的新 refresh_token；
  `validRescue` 又只接受 `expires_at > now + 10s`，新 token 一旦过期便救不回来，
  于是 `STS5.1806 invalid refresh token: 'the refresh token has been used'` 反复出现并被标「需要重新登录」。
- 修复 1：耐用账本 / current 指针仅在真正成功换出下一代时按 `expires_at` 单调前移写入；
  救援候选不再要求 access 未过期（一次性 refresh_token 仍是唯一可救回的凭据）；
  `authoritativeCredential` 先读耐用账本再读账号库，开刷前命中新代际直接复用，不烧旧 token。
- 根因 2：`400 TM.00001041 并发会话数已达上限(3个)` 被宿主按错误体文案误分类为 `why:"quota"`（卡片显示「额度用尽」）。
- 修复 2：`upstreamErrorOf` 显式把 `TM.00001041` 归为 `429 + Retry-After + signIn:"kept"`（会话限流，非余额耗尽）；
  真余额不足仍为 `402 + insufficient_balance`。
- 新增 3 条回归；全量 **148/148 通过**，check 58 assertions OK。

## 0.3.16 — 2026-12-28

**修复「新登录一个 CodeArts 账号，GUI 冒出两个账号」。**

- 根因：`src/oauth.mjs` 的 `persistOAuthCredential` 用 `access_key_id.slice(0,16)` 当 `accountId/uid`，
  而 `index.mjs` 登录回调用 `accountIdentityOf()` 解析 refresh_token 里的 IAM `principal_urn`。
  一次浏览器登录被写进 `plugin-auth.json` 两次（回调服务器直写一份 AK 前缀身份、宿主回调再写一份 IAM 身份），
  且 `writePendingOAuth` 非原子写与 callback 抢跑还会生成两枚不同 `session_id`。
- 修复：直写账号身份与回调统一走 `accountIdentityOf()`（无 profile 才回退 AK 前缀）；
  `writePendingOAuth` 改原子写；callback 先等 `flow.done` 再读匹配的 pending，
  只取同一枚 `session_id`，并清掉已消费的 pending。
- 新增 `tests/duplicate-account.test.mjs` 3 条回归；全量 **146/146 通过**，check 58 assertions OK。

## 0.3.15 — 2026-12-24

**官网内部通道与风控闸门收口，修复「显示要重新登录」后的内部模型/内部接口不可用。**

- 单一真源 `src/internal.mjs`：9 个官网内置模型（含 5 个多模态）、倍率白名单与 3 个必 404 id、
  风险网关错误码/会话退避/排队预算常量、国内 `snap-access.cn-north-4` + 国际 `ap-southeast-1`
  白名单、`SDK-HMAC-SHA256` / `X-Sdk-Date` / `Agent-Type` / `x-snap-traceid` / `maas_type` 等签名头。
- `src/api.mjs` `readBuiltinModels` 读官网 `/v1/builtin-models`（带 `supports_images`、`ratio`），
  `src/chat.mjs` 走内部通道、主机守卫（拒绝非白名单主机）、429 排队（`queue-status` + `retry-after`）
  与 `TM.00001041` 会话限流退避、多模态 406 归一为 400 且不再误判登录失效。
- `src/models.mjs` / `index.mjs` 动态目录合并 9 个内部模型与 OfficeAce 可计费模型（共 18 个），
  多模态标记来自官网 `supports_images`；`src/officeace.mjs` 用 `/v1/model-token-rates` 白名单与
  倍率名过滤，读不到时保留上一份好表或退化为静态集，绝不返回空目录。
- `src/localsignin.mjs` 提供只读本机登录通道（IDE `state.vscdb` 副本读取 + Desktop DPAPI/AES-GCM），
  `index.mjs` 增加两个登录方法并在到期时重读本机登录态，不消费 Desktop refresh token。
- 全量测试 **143/143 通过**，`scripts/check.mjs` 58 assertions OK；活体验证 `magpie provider models codearts`
  18 个模型、`magpie provider test codearts` 1059ms 通过。
- 真机补充验收：`/v1/builtin-models` 实测 9 条（5 条 `supports_images=true`）；
  `kimi-k3.1-pro` 2337ms、`deepseek-v4.1-flash-1017` 825ms（稳定 `x-ot-session-id`）均 HTTP 200 且正文正确；
  OfficeAce `/v1/model-token-rates` + `/v2/models` 实测 9 条可计费模型、`/v1/claw/client-subscription`
  内部接口实测可调用；OfficeAce MaaS 对话因该账号 AppKey 被网关拒 `APIG.1009`（`X-Magpie-Sign-In: kept`），
  属上游接入态，非插件登录失效。

## 0.3.14 — 2026-12-24

`auth.refresh` 对一次性 refresh_token 已用尽（`CODEARTS_DEAD_TOKEN`）**抛出 `signIn:"kept"`**
而不是返回 kept 对象：宿主对返回的任何对象都会发 `signIn "renewed"` 并误清 `logins.json`
的 `lapsed` 告警，同时绕过 `retryAfter` 退避；抛出后宿主按 30s→30min 退避重试且不误报成功。
新增 1 条回归，全量 **88 → 89**，`scripts/check.mjs` 54 assertions OK。

## 0.3.13 — 2026-12-24

**一次性 refresh_token 持久化救援 + 终态冷却，修复「插件突然要求重新登录」。**

### 现场根因

华为云 STS 的 refresh_token 是一次性的；2026-12-23 06:05:37 签发的 token（`iat`，
hash `453fb8c7…`，对应 access 到期 08:05:37+08）在约 08:00 被消费后，轮换出的
新 token 没有落盘，且 `~/.cache/magpie` 里的刷新缓存/current 指针缺失。09:08:49
宿主插件重载后拿旧 token 请求 STS，上游回 `400 STS5.1806 invalid refresh token:
'the refresh token has been used'`，插件直接抛 `signIn:"expired"`，宿主把账号
永久标记 `sign in again`（`signin-alerts.json` 记录 `lapsed CodeArts`）；此后
每轮重试都拿同一枚已用 token 打 STS，持续刷 1806 错误。

### 修复

- `src/auth.mjs` 刷新成功后把完整凭据原子写进**配置目录**的耐用账本
  `codearts-credential-<stable>.json`（不再只靠易被清的 `~/.cache`），且 current
  指针只按 `expires_at` 单调前移，临时文件名带随机后缀避免碰撞。
- 打 STS 前先读权威 `plugin-auth.json`（含 `.bak`）做 CAS 检查：若磁盘已是同账号
  更新的 refresh_token，直接复用，绝不烧手上旧 token；STS5.1806 时沿耐用账本 /
  缓存 / 账号库备份救援同账号最新凭据。
- 救援失败时写入持久死 token 标记并进入 `kept` 冷却（15 分钟），不再一次 1806
  就把账号永久判死、也不反复打 STS；超过 30 分钟仍救不回来才抛 `expired` 让宿主
  提示重新登录。
- 锁按**账号稳定键**（不再按 token）分片，陈旧锁用原子 `rename` 抢占并校验内容、
  释放时读回比对 owner；锁过期 20s → 90s（大于 STS 30s 超时），防止慢请求被抢锁
  导致双持锁烧同一枚一次性 token。
- `src/oauth.mjs` / `index.mjs`：登录回调、pending、plugin-auth 共用同一枚
  `session_id`；loader 被动续期写回前重读宿主最新记录，避免旧快照倒退覆盖新 token。
- 新增 `tests/refresh-durability.test.mjs` 7 例：缓存被清后耐用账本救援、CAS 零上游、
  死 token 冷却→硬上限 expired、陈旧锁 rename 抢占、活跃锁保护、宿主 5 分钟 lead
  真刷新。全量 **82 → 88**，`scripts/check.mjs` 54 assertions OK。

**注意**：本事故中轮换出的新 token 已不在本机任何文件/备份/缓存中，本次修复无法
事后救回该账号；装机后需重新登录一次，此后轮换 token 由耐用账本保底。

## 0.3.12 — 2026-12-16

精简 README 至参考仓库的安装、备份、验证、开发格式；修正插件摘要拼写，并改用固定版本发布标签。

## 0.3.11 — 2026-12-12

**SDK-HMAC 签名头一致性 + OfficeAce 错误诊断（P2/P3）。**

- `src/sign.mjs`：非 GET 不再无条件覆盖调用方显式 `content-type`（旧版按旧值签名、按 `application/json` 发出，charset 丢失且服务端严格验签会失败）；只有调用方没给时才补默认值。
- `src/officeace.mjs`：非 2xx 收上游 `code/message/msg`（最多 8KiB 读入、300 字输出，长令牌打码），不再只抛 `HTTP xxx` 让 `withMaas` 的 catch 吞成空壳 502。
- 新增 `tests/audit-round11-sign-error.test.mjs` 6 条；旧源 2/6 绿、4 条红，新源 6/6 绿；全量 **76 → 82**，check 54 assertions OK。

## 0.3.10 — 2026-12-12

**第十九轮自检：修回被注释吞掉的 `session_id`；账号库改原子写并认 `MAGPIE_CONFIG_DIR`。**

### 缺陷 1（P1）：`credentialFromTokenResponse` 从不写 `session_id`

`src/auth.mjs` 里那段注释的末行本该是一行代码，却写成了

```js
// 一分钟内几次续期就把账号的 3 个槽占满（TM.00001041）。`r`n    session_id: keepSessionId ?? randomSessionSeed(),
```

反引号包着的 `r`n 是字面量而不是转义，`session_id:` 整句留在注释里。后果：
每次签发凭据都不带 `session_id`，`refreshCredential` 的「沿用旧槽」永远拿到
`undefined` → 每次续期新建会话槽，一分钟内几次就把账号 3 个槽占满
（TM.00001041）；`sessionIdsOf`、`officeace.mjs` 的按 session 归并也全部退化成
按 `access_key_id` 归并（而 `access_key_id` 每次续期都变）。

修复：注释与赋值分两行，赋值为 `session_id: keepSessionId ?? randomSessionSeed()`。

### 缺陷 2（P1）：账号库写入非原子，且忽略 `MAGPIE_CONFIG_DIR`

`persistOAuthCredential` 用 `writeFileSync(authPath, …)` 直接覆盖整个
`plugin-auth.json`（全部 provider、全部账号）；进程在写一半时被杀就是半截
JSON —— 与本工作区「停 magpie 抹 key」事故同源的破坏面。同时它把路径写死
`~/.config/magpie`，而 `PENDING_FILE()` 认 `MAGPIE_CONFIG_DIR`：设了该环境变量
（便携装机、多实例、测试）时登录「成功」但账号出现在另一个目录。
账号库不存在时 `JSON.parse(readFileSync(...))` 还会直接抛（首装写不进账号）。

修复：`configDir()` 统一解析顺序（`MAGPIE_CONFIG_DIR` → `~/.config/magpie`），
`writeJsonAtomic()`（同目录 tmp + `renameSync`，失败清 tmp，0600），ENOENT 按
空库处理，损坏的账号库显式抛出（不静默覆盖别的账号）。

### 缺陷 3（P2）：签到账本同样非原子；路径忽略 `MAGPIE_CONFIG_DIR`

`src/checkin.mjs` 的 `saveLedger` 直接覆盖 `codearts-checkins.json`，崩溃留
半截 JSON → `loadLedger` 解析失败 → 当天已确认记录全丢 → 重复 `POST claim`。
现改为 tmp + rename，路径解析与 `oauth.mjs` 一致（`MAGPIE_CODEARTS_LEDGER`
优先）。

### 测试

`tests/round21-session-persist-1310.test.mjs`（6 例）：签发带 session_id、
续期不换槽、账号库落在 `MAGPIE_CONFIG_DIR`、首装无账号库也能写、同账号单槽/
换账号新增槽、pending 与账本无 tmp 残留、损坏账号库不静默覆盖。
全库 76/76 绿。
## 0.3.9 — 2026-12-11

**第四轮自检：OA 续期重发带新对子 + 空回复归一 + 稳定缓存键 + max_completion_tokens 归一**

- **OA 续期重发原来白重试**（P1）：`maasChat` 的 `call(c)` 闭包写死 `basicAuth(cred)`，
  续期换发后重发仍带旧 Basic 对子 → 注定同一个 APIG.1009。现用参数 `c` 的对子与基址。
- **OA 非流式 200 但空 SSE** 原来透传空 chat.completion（宿主只显示 empty reply）；
  现归 502 provider_error「空回复」。
- **MaaS 落盘缓存键改稳定 session_id**：ak 每次续期轮换，按 ak 键续期后全 miss 白跑 CLAW。
- **`max_completion_tokens` 归一到 `max_tokens`**：网关不认 OpenAI 新参数会 400 unknown param。
- 移除源码里遗留的占位导出 `OA_TOKEN_RATES_PATH`（无引用）。
- 测试 66 → 70 例全绿（新对子重发 / 空 SSE 502 / 稳定键缓存 / max_tokens 归一 四例）。
## 0.3.8 — 2026-12-11

**第三轮自检：救援指针键修正 + session_id 不再被剥掉 + 非流式 usage + 救援写回**

- **救援指针改按稳定键**（`session_id` → 账号 id → ak）：实测 STS 每次续期 `access_key_id`
  都轮换（HSTA… 各不相同），0.3.7 按 ak 写/读指针导致滞后实例**永远救援不到**；现按跨刷新
  不变的 session_id 键，ak 轮换也能救回。
- **`credentialOf` 的 KEYS 补 `session_id`**：原来解析凭据时把它剥掉，续期后 session_id 丢失
  （会话头靠 identity 兜底才没占满槽）；现续期沿用旧 session_id。
- **非流式也注入 `stream_options.include_usage`**：折叠依赖末帧 usage，原来只给流式注入。
- **救援复用但凭据确实换了也写回**（被动续期 + OA renew）：否则记录停留旧 token 反复 401。
- 测试 63 → 66 例全绿（session 保留 / ak 轮换救援 / 非流式 include_usage 三例）。
## 0.3.7 — 2026-12-11

**续期功能优化：不烧一次性 token + 滞后实例救援 + 瞬态失败不判退出**

- **没到续期窗口不打 STS**：`refreshOnce` 默认跳过 `expires_at` 仍在 5min 窗口外的凭据
  （`skipped:true`），主动续期/OA renew 不再提前烧掉一次性 refresh_token；`force:true` 才真刷。
- **滞后实例救援**：每次成功续期另写 `codearts-current-<ak>.json` 指针；拿旧 token 的实例
  即使过了结果缓存 TTL，被判死（STS5.1806）时先救援同账号最新凭据，救不到才抛 expired。
  结果缓存 TTL 60s → 10min，覆盖宿主重建/多进程滞后。
- **进程内单飞**：文件锁拦跨进程之外再加 Map 单飞，同进程并发只打一次 STS。
- **瞬态失败不判退出**：`auth.refresh` 网络抖动/限流/别人正在刷 → 返回 `{signIn:"kept"}`；
  只有 invalid_grant/缺 refresh_token 才 expired。
- **伪过期不续期**：被动 401 但 `expires_at` 仍远在未来（WAF/时钟/网关抖动）→ 不烧 token，
  503+kept+Retry-After 让宿主稍后重试；真过期才 force 续期+重发。
- **OA renew 省一次 STS**：凭据没到期只重跑 CLAW 补对子；对子变化也写回（原来仅 !reused 才写）。
- 测试 58 → 63 例全绿（新增 skip/救援/单飞/kept/伪过期 五例）。
## 0.3.6 — 2026-12-10

**第二轮 skill 对照自检：续期保 OA 凭据 + 429/余额语义 + 看门狗只认真帧 + 目录/额度提速**

- **STS 续期不再抹掉 OfficeAce 凭据**：`auth.refresh` 与被动续期写回都把旧 access 上的
  `model_app_key/secret/maas_base_url` 带进新 access（原来每次续期 OA 就掉凭据）。
- **429 必带 Retry-After**（上游头或默认 5s），错误体文案带秒数；**余额/积分耗尽归 402 + kept**
  且文案带「余额不足」，防网关按普通 429 指数重试放大成挂死。
- **空闲看门狗只认真实数据帧续期**：keepalive/心跳注释不再续期（上游挂死但发 ping 时也能中断）；
  提前收到 `data: [DONE]` 主动 cancel 归还连接。
- **流式注入 `stream_options.include_usage`**（上游不接受时自动去掉重发），宿主计费/显示拿得到 usage。
- **模型目录 TTL 缓存**：10min 成功 / 30s 失败 + inflight 去重 + 落盘；builtin 与 MaaS 目录并行读。
- **额度三路并行**：统计 / 免费余额 / OA 积分互不依赖，不再串行相加 latency；失败缓存 5s（原 60s）。
- **restoreToolNamesInStream 兼容 CRLF** 分帧。
- 新增 `scripts/check.mjs`（54 项 manifest/契约/源码卫生断言）；测试 52 → 58 例全绿。
## 0.3.5 — 2026-12-10

**全面自检（第二批）：OA 模型密钥被拒不再把 CodeArts 账号标失效 + 10 项静默故障**

- **P0 OA 聊天裸 401 会登出整个账号**：`APIG.1009 AppKey or AppSecret is invalid` 来自 MaaS 网关的
  Basic 对子（与 OAuth/STS 登录态无关），原样透传 401 会让 magpie 把同一张卡片上的 CodeArts
  账号标成「已退出登录」。现在归类为 403 + `X-Magpie-Sign-In: kept`，并在报错前做一次
  「STS 续期 → 重新下发 Basic 对子 → 指纹变了才重发」的自愈（指纹没变不重发）。
- **续期/补 MaaS 凭据写回改为合并**：`client.auth.set` 是整体替换，原来整份覆盖会丢账号别名、
  uid 和 OA 字段。现在 `{...旧记录, ...新凭据}` 并保留别名。
- **OA 凭据落盘缓存**：MaaS Basic 对子补一次写进 `codearts-maas.json`（6h），
  冷启动不再每次白跑一次 CLAW 权限校验；权限接口没下发 key 时自动走
  `client-subscription`（OfficeAce 客户端「接入模型」同款端点）补发。
- **OA 模型带 `codearts/` 前缀时改走 MaaS 分支**：原来前缀没归一，会落进 CodeArts 签名路径。
- **取消请求真正传到上游**：`signal` 一路传到 fetch，用户中断后上游不再继续生成计费；
  连接阶段 30s 超时只保响应头，不掐长流。
- **首帧后空闲看门狗**：出过帧但上游挂死时 60s 中断（`MAGPIE_CODEARTS_IDLE_MS` 可调）。
- **CRLF SSE 兼容**：`\r\n\r\n` 分帧不再静默丢帧（代理返回 CRLF 时整段无内容）。
- **签到走宿主 fetcher**：原来签到绕过宿主代理/传输层直连全局 fetch。
- **工具调用兜底**：上游没给 finish 帧但折出 tool_calls 时，`finish_reason` 补 `tool_calls`。
- **免费余额 60s 缓存**：每次读卡都问一遍 `/tokens/balance` 的往返省掉。
- 删除两处恒真假条件死代码；测试 41 → 51 例，全绿。
## 0.3.4 — 2026-12-10

**卡片可读性 + 免费额度判定提速**

- **OfficeAce 额度不再参与路由**：6 个 OA 窗口（联网搜索/生图/PPT模板/文件/去水印）此前都
  `aside:false`，magpie 会把「生图剩 2 张」当成选号权重，和 CodeArts 积分窗口抢请求。
  现在全部 `aside:true`，只展示不参与选号。
- **额度名中文化**：`online_search_count` → 联网搜索、`officeace_watermark` → 去水印
  （之前漏在映射表外），到期日从名字里挪到 `resetsAt` 字段 + 显示在右侧
  （`剩余 200 / 200 · 12-22 到期`），不再挤掉数字。
- **已领完的活动窗口不占位**：`bonus_skus` 里 `剩余 0 / 300`（已订阅且用完）不再塞进卡片。
- **benefit 判定结果落盘**：能否走免费通道此前只记在内存 Map，而 magpie 每个请求都冷启动
  插件宿主 —— 等于每次请求都白跑 `claim` + `balance` 两个往返。现在写
  `~/.cache/magpie/codearts-benefit.json`（可用 1 小时 / 不可用 5 分钟，按天重置）。
- **数字精度**：`16600` 从「1.7万」改「1.66万」，`611416315` 从「61149万」改「6.14亿」。
- `readStats` 保留厂商原始字段（`package_credit_*`），不再只留 `value`。
- `readCreditBatches` 用上游查询形状（`packageTypes[]` + 排序），并对 `APIG.0101 404`
  记 1 小时负缓存，避免每次读额度都白跑两三个请求。
- 缓存读写抽成 `readJsonCache`/`writeJsonCache`，与 unavailable 备忘共用一套原子写。
- 测试 41 例全绿。

## 0.3.3 — 2026-12-10

**全量自检后的修复批：签到白丢 100 分、余额窗口空白、登录两天就掉线**

对照 `magpie` 插件契约与上游实现逐条核过，本轮修掉的都是「面板上看不出来、但每天在损失」的问题。

- **签到一直没生效（最严重）**：`/v1/ops/delivery` 的数据在 `data.items`，代码只读顶层
  `items`，于是永远拿到空数组，每天静默返回「当前没有每日领取活动」——每天白丢 100 积分。
  同时过滤条件从「只认 `USER_LOGIN` + 标题含签到」改为「领所有 `claimable === true`」，
  每日签到与一次性福利一起领；`claimable:false`（需学生/实名认证、已领）照旧跳过。
  实测：修前 `{"items":[]}`；修后返回 campaign 34，实跑 `claimed 每日签到领100积分 +100 积分`，
  余额 5958.92 → 6058.70。
- **余额窗口全部空白**：`/snap-manager/v1/package/credit/page` 在当前环境回 `APIG.0101 404`
  （API 未发布），而窗口只从该接口的批次生成 → 卡片上没有任何额度条。现在窗口直接取
  `statistics/plugin` 的 `package_credit_amount/_remain/_expiring_amount`（总积分/基础包/
  按需包/赠送包，只有「总积分」参与路由，其余 `aside`），批次降级为「补到期时间」，
  接口挂了余额照常显示；404 记 1 小时负缓存，不再每次读额度都白跑请求。
- **登录两天就掉线**：CodeArts 的 refresh_token 是一次性的，此前 loader 里并发刷新会让
  后到的请求撞 `STS5.1806 'the refresh token has been used'`，账号被标已退出。
  现在补上 `auth.refresh`（宿主单飞入口，返回值按合并语义写回），并由 `refreshOnce` 提供
  **跨进程单飞**：文件锁 + 60 秒内同 token 结果复用 + 锁超时接管，内存 Map 拦不住的并发也安全。
- **续期换掉会话槽**：`credentialFromTokenResponse` 每次刷新都新生成 `session_id`，
  而它决定 `x-ot-session-id`——续期一次就换一个会话槽，一分钟几次就把账号的 3 个槽占满
  （`TM.00001041`）。现在续期沿用旧 `session_id`。
- **协议对齐上游**（这四条决定「能不能跑通」）：
  - 大陆站任何非空 `stop` 都被网关 400（`InferHub.001001005.400`）→ 一律删除；
  - GLM 系带 tools 时注入 `tool_stream:true`，否则参数攒到最后一次性发、60s 空闲被断流；
  - 工具名 >64 字符按 `前55_hash8` 截断，且覆盖 `tool_choice`、历史 `tool_calls`、
    `role:tool` 的 name；回复流里分片到达的短名再拼回原名（只在真的截断过时才重打包）；
  - 模型不接受 `thinking`/`tool_stream`/`reasoning_effort` 时（400）去掉该参数重发一次。
- **错误分类**：`403 TM.00000001`（WAF「网络繁忙」）→ 503 + `kept`，不再让好账号被当失效；
  内容审核 `InferHub.ModelArts.81011` → 400 `content_filter` + `kept`，且先于 401/403 判；
  `APIG.0602`（STS 临时凭据过期，是 400 不是 401）也触发续期。
- **请求体 >12MB 本地就 413**：此前要等 APIG 收完 12MB 再回 401 `body too large`
  （伪装成签名错，实测约 30 秒）。
- **模型条目**：补 `free`（免费模型不再按付费计权）与 `toolcall`（动态目录用无下划线拼写，
  只写 `tool_call` 在 `provider.models()` 里会被静默当 false）。
- **契约合规**：`config()` 改 `??=`（不覆盖用户改过的模型开关）；`signedRequest` /
  `usage` / `checkin` / OfficeAce V11 / MaaS 全部改用宿主注入的 `options.fetch`；
  `package.json` 补 `magpie.summary`、`files` 补 `opencode.mjs`/`opencode2.mjs`、加 `npm test`。
- 签到：全部为「已领/不可领」时不再谎报 `claimed`（初值改 `done`）。
- 测试 41 例全绿（新增 `tests/protocol.test.mjs` 9 例：stop/tool_stream/工具名截断与回填/
  WAF 与审核分类/413/free 与 toolcall/refresh 单飞）。

## 0.3.2 — 2026-12-08

**修复「插件用不了 / 空回复」：benefit 误路由 + 厂商错误帧被吞**

- 根因 1（致命）：免费模型无条件带 `maas_type: benefit` 头。账号不在 benefit 分组时
  （领取回 `4000 invalid channel, group not found`、余额 0）上游把请求路由到未发布的
  免费通道，回 200 + `InferHub.APIG.0101.404` 错误帧 —— glm-5.3-flash 表现为 45s 空流。
  实测：带头 1.6s 零帧 404；不带头 2.7s 正常回「你好」。现在先验证账号能否用 benefit
  （领取成功或余额>0），不能就不带头、走正常通道；状态按账号分别缓存。
- 根因 2：上游业务错误塞在 SSE 数据帧里（`{"text":"[DONE]","error_code":"TM.000010051",
  "error_msg":"您当前无权调用该模型…"}`），此前原样透传，宿主解析不了就报
  `an empty reply (the model answered nothing)`。现在识别厂商错误帧并转成 HTTP 错误：
  无权调用 → 403、模型未发布 → 502，消息带原始错误码；非流式折叠同样抛错（不再 200 空回复）。
- 新增首帧看门狗：30s 内没有任何数据帧即中断上游并回 502 `empty_stream`（带诊断：
  耗时/数据帧/正文字节/思考字节/finish），不再拖到宿主超时。`MAGPIE_CODEARTS_FIRST_FRAME_MS` 可调。
- 新增诊断日志：成功时记首帧耗时/正文/思考字节；流结束但零正文记 warn。
- 模型目录：账号对某模型回过 `TM.000010051`/`APIG.0101` 后，该模型 6 小时内不再列出。
- 测试 32 例全绿（新增 8 例：错误帧识别、403/502 映射、空流、首帧超时、流式透传、思考-only）。


## 0.3.1 — 2026-12-07

**修复官网活动读取（此前签到一直空跑）**

- 活动列表 `/v1/ops/delivery` 需要 Agent-Type: PromptCenter / X-Language: zh-cn 参与签名，
  且 extra 头必须 lowercase 才能通过服务端校验（此前 400 TM.00001001 → 401 APIG.0301 → 200）
- 响应数据在 `data.items`（此前只读顶层 items，永远为空）
- 签到改为领所有 `claimable=true` 的活动（每日签到 + 一次性福利），不再只限 USER_LOGIN/标题含签到
- 实测当前账号 3 个活动：每日签到已 CONFIRMED、两个学生福利需认证，均正确跳过


## 0.3.0 — 2026-12-07

**去掉独立 OfficeAce provider：只保留 CodeArts 一张卡 + 内部两个功能**

- index.mjs 只导出 CodeArtsPlugin 一个工厂，opencode.mjs 只重导出 CodeArtsAuthPlugin
- OfficeAce 模型以 officeace- 前缀留在 CodeArts 卡内，积分窗口合并显示，loader 路由到 MaaS
- OAuth 凭据只写 codearts 账号槽，不再写 officeace 槽
- 测试 24 例全绿


## 0.2.6 — 2026-12-07

**修复新增账号登录：凭据落盘避免 promise 丢失**

- 浏览器 307 跳回成功但 magpie 报 the sign-in failed —— 根因是 GUI 登录流程中
  插件实例被重建，内存里的 flow.done promise 丢失
- 回调拿到 STS token 后写 `codearts-oauth-pending.json`（600），callback 从文件读，
  内存 promise 仅作后备
- 同时修掉 git 恢复时带入的重复 import / 文件头（语法错误）


## 0.2.5 — 2026-12-07

**修复新增账号登录失败（the sign-in failed）**

- 回调服务器按官方 IDE 协议重写：成功后 307 跳回 `portal/login?login_succeed=true`（此前回 200 HTML，
  华为云 SSO 上下文没走完，magpie 判 sign-in failed）
- 监听端口强制 ≥10000（官方 IDE 口径），失败重试 20 次
- callback 兼容 flow.result / flow.done（防重复消费 promise）
- 测试 +3（授权 URL / 国际站 / SSO 跳转）


## 0.2.4 — 2026-12-07

- OfficeAce 积分窗口修正：解析订阅接口的 skus[].quotas / bonus_skus（此前只读 buckets，窗口为空）
- MaaS 凭据从订阅接口 model_infos 读取（比 CLAW 可靠），聊天显式关思考（reasoning 会吃掉小 max_tokens）
- 实测：订阅读出 7 个窗口；bonus 每日领取 +50 成功；MaaS 聊天 200


## 0.2.3 — 2026-12-07

- OfficeAce 卡片名简化为「OfficeAce」（去掉括号说明）
- 修复 OAuth 登录失败：callback 补 accountId/uid（magpie 用它区分账号，缺了就判 sign-in failed）


## 0.2.2 — 2026-12-07

**一个包两个插件工厂（两个 provider 卡），修正 opencode.mjs 导出名不匹配**

- index.mjs 导出 CodeArtsPlugin + OfficeAcePlugin（各管各的 provider）
- opencode.mjs 按插件宿主期望的名字重导出：CodeArtsAuthPlugin / OfficeAceAuthPlugin
- 之前的「合并成一张卡」是错误理解：用户的意思是一个安装包/仓库里有两个 provider 功能


## 0.2.1 — 2026-12-07

**两个卡片合并成一个**

- 只导出 CodeArtsPlugin 一个插件工厂；OfficeAce 不再单独注册 provider
- OfficeAce 模型以 `officeace-<id>` 前缀出现在同一张卡片的模型表里，loader 按前缀路由到 MaaS 后端
- 凭据从 codearts 账号里的 MaaS 字段读，旧账号回退只读本机 officeace 槽
- 积分窗口与每日 bonus 领取合并进同一张卡片的 usage/checkin


## 0.2.0 — 2026-12-07

**整合 OfficeAce（华为云 AgentArts / MaaS）为第二个 provider**

- 同一个华为云 OAuth 登录，凭据自动写到 officeace 账号槽；也支持粘贴凭据
- V11-HMAC-SHA256 签名（订阅/积分/bonus 领取），SDK-HMAC 读 CLAW 权限接口的 MaaS appKey
- MaaS 模型目录（catalog ∩ rates 白名单，过滤实测 404 的 id）与 Basic 认证聊天转发
- 积分额度（订阅窗口）+ 每日 bonus 领取（checkin 钩子）
- 官方 OfficeAce 图标；测试 21 例全绿


## 0.1.3 — 2026-12-07

**每日签到（每日领取）集成**

- `auth.checkin` 钩子：GET /v1/ops/delivery?channel=IDE 列活动 → POST /v1/ops/claim → 带 benefit.id 时 POST /v1/ops/confirm
- 幂等：CLAIMED 状态判「今天已领取」；账本 ~/.config/magpie/codearts-checkins.json 记录当天已确认项，未确认项下次补确认
- 与 0.1.1 的每日免费额度（benefit/claim）合计，CodeArts 两个积分获取渠道都已接入
- 测试 16 例全绿


## 0.1.2 — 2026-12-07

- 插件图标换成 CodeArts 官方 logo（256px PNG，与其他插件一致的 data URL 形式）

## 0.1.1 — 2026-12-07

**免费额度整合（参考 magpie-community/plugins 协议）**

- 免费模型（glm-5.3-flash / deepseek 系）调用带签名头 maas_type: benefit，走每日免费 token 池、不扣积分
- 每日自动领取免费额度（POST /api/v1/benefit/claim，失败 1 小时重试）
- 积分卡片 note 显示免费额度余额（GET /api/v1/user/tokens/balance）
- STS 临时凭据过期（400 APIG.0602）触发自动续期（此前只认 401）
- 测试 15 例全绿

## 0.1.0 — 2026-12-07

**自研独立实现，首个可用版本**

- 华为云 OAuth 登录（PKCE + DPoP + STS）与粘贴凭据两种方式
- 华为云 SDK-HMAC-SHA256 签名聊天转发：模型去前缀 / 思考开关 / `max_tokens` 钳 65536 /
  **强制流式**（CodeArts 只对流式回答计费，非流式 200 不扣积分）
- SSE 直通 + 非流式调用方折算 `chat.completion`；工具名 64 字符截断
- 模型目录（内置 8 个 + 账号 live 目录）、积分用量（统计接口 + 积分池批次）
- STS 自动续期：401 刷新一次后重试；凭据写回 magpie 账号
- 单测 11 例（签名 / 请求改写 / SSE 折叠 / 凭据 / 身份）
