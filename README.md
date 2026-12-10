# magpie-codearts

Huawei Cloud **CodeArts**（华为云 CodeArts 智能体模型）+ **OfficeAce**（华为云 AgentArts / MaaS）的 magpie / OpenCode 供应商插件 —— **自研独立实现**，不依赖上游插件。

**一张卡同时包含两个产品**：CodeArts 模型与 OfficeAce 模型共用一次华为云 OAuth 登录，卡片上同时显示两边积分。

## 功能

| 能力 | 说明 |
|---|---|
| **华为云 OAuth 登录** | 浏览器授权（PKCE + DPoP + STS 换凭据），授权后自动写回账号 |
| **粘贴凭据登录** | 直接粘贴 `{"access_key_id":…,"secret_access_key":…,"security_token":…}`（兼容含 `refresh_token` 的完整 JSON） |
| **签名聊天转发** | 华为云 SDK-HMAC-SHA256 签名；请求改写（模型去前缀、思考开关、`max_tokens` 钳 65536、**强制流式**——CodeArts 只对流式回答计费）；SSE 直通，非流式调用方自动折算 `chat.completion` |
| **自动续期** | `auth.refresh` + 跨进程单飞：一次性 `refresh_token` 不会被并发请求烧掉；续期沿用原 `session_id`，不漂移会话槽 |
| **模型目录** | 内置 8 个 CodeArts 模型 + 账号自己的 `/v1/model/builtin` 目录 + OfficeAce 的 MaaS 模型 |
| **积分用量** | 卡片窗口：总积分 / 基础包 / 按需包 / 赠送包 + OfficeAce（联网搜索、生图、PPT 模板、文件、去水印），带「即将过期」与到期日 |
| **每日签到** | `auth.checkin`：列全部 `claimable` 活动 → claim → confirm，按天幂等，未确认项下次补确认 |

## 积分获取（全部接入）

| 渠道 | 动作 | 说明 |
|---|---|---|
| 每日签到（每日领取） | `auth.checkin` | `/v1/ops/delivery?channel=IDE` 列活动（数据在 `data.items`）→ claim → confirm；按天幂等 |
| 每日免费额度 | 聊天时自动 | 免费模型调用带 `maas_type: benefit`，每天自动 `benefit/claim`（能否走 benefit 按账号验证并落盘缓存） |
| 活动积分包 | 只读展示 | `ops/credit` 活动奖励，显示在积分卡片 |
| OfficeAce 每日 bonus | `officeAceBonusClaim` | 订阅接口 `bonus/claim` |

## 免费额度

免费模型（`glm-5.3-flash` / `deepseek-v4-flash-0731` / `deepseek-v4-pro-0813` / `deepseek-v4.1-flash`）调用时自动带 `maas_type: benefit`，从**每日免费 token 池**计费，不扣积分。

能否走 benefit 必须对账号验证一次（账号不在 benefit 分组时上游会回 200 + `APIG.0101.404` 错误帧），结果落盘在 `~/.cache/magpie/codearts-benefit.json`：可用 1 小时、不可用 5 分钟，按天重置。

## OfficeAce（华为云 AgentArts / MaaS）

**不是第二个 provider**，是同一张卡里的第二组模型：MaaS 凭据（`model_app_key` / `model_app_secret` / `maas_base_url`）从 CLAW 权限接口读到后挂在同一份账号记录上。

- 聊天：`{maas_base_url}/v2/chat/completions`，`Authorization: Basic base64(appKey:appSecret)`
- 额度：V11-HMAC-SHA256 签名的订阅接口，按 `skus[].quotas[]`（功能次数）与 `bonus_skus[]`（活动积分）出窗口
- OfficeAce 的窗口一律 `aside: true`：只展示，不参与 CodeArts 模型选号（额度单位不同，参与会把请求分到错账号）

## 安装

```bash
magpie plugin add github:nircikt/magpie-codearts
magpie provider on codearts
```

## 登录

1. **浏览器登录**：点登录后打开华为云授权页，完成授权自动回写（4 分钟有效）。
2. **粘贴凭据**：把 CodeArts 客户端/旧插件里的凭据 JSON 粘进来。

## 协议要点（厂商协议事实）

- 聊天：`POST https://snap-access.cn-north-4.myhuaweicloud.com/api/v2/chat/completions`
- STS：`https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens`（`client_id=codearts-agent`，PKCE + DPoP）
- 统计：`GET /snap-manager/v1/statistics/plugin`（`usageTotalPackageCredit` 等，带 `package_credit_amount/_remain/_expiring_amount`）
- 签名：`SDK-HMAC-SHA256`（`x-sdk-date` / `x-sdk-content-sha256` / `x-security-token` 参与规范请求）
- 计费：**只对流式回答计费**（非流式 200 返回 token 但不扣积分），所以插件一律发 `stream: true`

### 已对齐的上游行为（不加就会出错）

| 事实 | 处理 |
|---|---|
| 大陆站任何非空 `stop` 都被网关拒（`InferHub.001001005.400`） | 一律删除 |
| GLM 系带 tools 时参数攒到最后一次性发，60s 空闲被断流 | 注入 `tool_stream: true` |
| 工具名 >64 字符报 `InferHub.001001017.413` | 截成 `前55_hash8`，覆盖 `tool_choice` / 历史 `tool_calls` / `role:tool` 的 name；流式回复里再拼回原名 |
| 请求体 >12MB 被判 `APIG.0301 body too large`（伪装成签名错，约 30s 后才回） | 本地 >12MB 直接 413 |
| `403 TM.00000001`（WAF「网络繁忙」）不是登录失效 | 转 503 + `X-Magpie-Sign-In: kept` |
| `InferHub.ModelArts.81011`（内容审核）先于 403 判 | 转 400 `content_filter` + `kept` |
| `APIG.0602` 是 **400**（不是 401） | 也触发续期 |
| `x-ot-session-id` 只有 3 个会话槽（`TM.00001041`） | 由账号身份派生且续期不换 |
| `package/credit/page` 在部分环境未发布（`APIG.0101 404`） | 记 1 小时负缓存，余额改由 `statistics/plugin` 的 metrics 出窗口 |

## 开发

```bash
npm test          # 41 例：签名 / 请求改写 / 工具名截断与回填 / 错误分类 / 413 / refresh 单飞
```

## 许可

MIT。华为云 / CodeArts / OfficeAce 商标归其权利人所有，本插件与华为无官方关联。
