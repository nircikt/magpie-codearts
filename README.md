# magpie-codearts

Huawei Cloud **CodeArts**（华为云 CodeArts 智能体模型）的 magpie / OpenCode 供应商插件 —— **自研独立实现**，不依赖上游插件。

## 功能

| 能力 | 说明 |
|---|---|
| **华为云 OAuth 登录** | 浏览器授权（PKCE + DPoP + STS 换凭据），授权后自动写回账号 |
| **粘贴凭据登录** | 直接粘贴 `{"access_key_id":…,"secret_access_key":…,"security_token":…}`（兼容含 `refresh_token` 的完整 JSON） |
| **签名聊天转发** | 华为云 SDK-HMAC-SHA256 签名；请求改写（模型去前缀、思考开关、`max_tokens` 钳 65536、**强制流式**——CodeArts 只对流式回答计费）；SSE 直通，非流式调用方自动折算 `chat.completion` |
| **模型目录** | 内置 8 个模型 + 登录后读账号自己的 `/v1/model/builtin` 目录 |
| **积分用量** | 统计接口读数（可用积分、各积分池）+ `usage()` 卡片窗口 |
| **自动续期** | STS `refresh_token` 换新凭据，401 时自动刷新并重试一次 |

## 免费额度（0.1.1 起）

免费模型（glm-5.3-flash / deepseek-v4-flash-0731 / deepseek-v4-pro-0813 / deepseek-v4.1-flash）调用自动带 maas_type: benefit 头，从**每日免费 token 池**计费（不扣积分）；插件每天自动领取一次免费额度（失败 1 小时重试），积分卡片的 note 里显示免费额度余额。

## 积分获取（全部接入）

| 渠道 | 动作 | 说明 |
|---|---|---|
| 每日签到（每日领取） | auth.checkin | /v1/ops/delivery?channel=IDE 列活动 → claim → confirm；按天幂等，未确认项下次补确认 |
| 每日免费额度 | 聊天时自动 | 免费模型调用带 maas_type: benefit，每天自动 benefit/claim |
| 活动积分包 | 只读展示 | ops/credit 活动奖励，显示在积分卡片 |
| 每日登录奖励 | 自动 | 统计接口 usageBasicPackageCredit 自动入账 |
## OfficeAce（华为云 AgentArts / MaaS）

插件同时提供第二个 provider `officeace`：模型走 MaaS API，积分走订阅接口，每日 bonus 可领。登录时用同一个华为云账号授权即可，MaaS 凭据（`model_app_key` / `model_app_secret`）自动从 CLAW 权限接口读取并写进自己的账号槽。也可以粘贴 `access` / `secret` / `securityToken` / `modelAppKey` 的 JSON。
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
- 统计：`GET /snap-manager/v1/statistics/plugin`（`usageTotalPackageCredit` 等）
- 签名：`SDK-HMAC-SHA256`（`x-sdk-date` / `x-sdk-content-sha256` / `x-security-token` 参与规范请求）
- 计费：**只对流式回答计费**（非流式 200 返回 token 但不扣积分），所以插件一律发 `stream: true`

## 开发

```bash
node --test          # 单测（签名 / 请求改写 / SSE 折叠 / 凭据）
```

## 许可

MIT。华为云 / CodeArts 商标归其权利人所有，本插件与华为无官方关联。
