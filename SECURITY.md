# SECURITY.md — 安全与凭据处理

## 凭据存储

- 登录凭据由 magpie 账号库管理（`MAGPIE_CONFIG_DIR/plugin-auth.json`，宿主 0600 落盘）。
- 插件自身缓存（目录/免费额度/不可用模型/本机用量/护栏/邀请账本/自更新状态）落在
  `MAGPIE_CACHE_DIR`（默认 `~/.cache/magpie`），写文件用临时文件 + `rename` 原子替换，
  含凭据派生态的文件用 `0600`。
- 永久 AK/SK 仅在用户显式开启 `permanentAkSk` 后可用，默认关闭；开启后也不写日志、不回显。

## 出站边界

- 只对固定官方主机签名：`snap-access.cn-north-4.myhuaweicloud.com`、
  `opengw.developer.huaweicloud.com`、OfficeAce 的 CLAW/SUB/MaaS 域；国际站凭据只签
  `ap-southeast-1` 主机（`src/environments.mjs` 校验）。
- 企业端点（`customBaseUrl`）必须 HTTPS、无用户信息/查询/片段，主机名才被放行。
- 上游请求显式设置官方 User-Agent；`scripts/check-ua.mjs` 阻止 `magpie/`、`node/`、`undici`。
- 不跟随跨站重定向（`redirect: "error"`），凭据不写入 URL/日志。

## 隔离浏览器（加号登录）

- 每次 `mkdtemp` 新建一次性 `--user-data-dir`，只打开授权链接；不启用调试端口，
  不读取/复制/删除用户日常浏览器配置；回调结束或失败即关闭子进程并清理临时目录。
- 找不到浏览器时退化为在原浏览器打开授权链接（不注入任何配置）。

## 本机凭据复用

- 只读 CodeArts Agent IDE 的 `state.vscdb` / CodeArts Desktop 的 DPAPI 加密存储；
  不回写原文件、不消费其 `refresh_token`；凭据到期后由原客户端续期。

## 日志与诊断

- 日志与 `scripts/doctor.mjs` 输出仅展示账号 id、到期时间与缓存槽位，不打印 token/AK/SK。
- 响应错误体截断 300 字内，长串凭据形态自动脱敏为 `***` + 后 4 位。

## 上报

发现凭据泄露或越权问题请通过 GitHub Security Advisory 私密上报，勿公开 issue 附 token。
