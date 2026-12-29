# AGENTS.md — magpie-codearts 仓库约定

本仓库是 magpie / OpenCode 的华为云 CodeArts + OfficeAce provider 插件（自研独立实现）。
改动前必读 `CHECKLIST.md` 与 `SECURITY.md`。

## 目录

- `index.mjs`：插件工厂 `CodeArtsPlugin`（唯一函数导出；agent 桥接是对象导出，不会被当第二工厂）
- `src/`：auth / oauth / chat / api / models / officeace / checkin / usage / localsignin /
  v11 / sign / crypto / util / internal / i18n / localusage / riskguard / invite / selfupdate /
  isolated-browser / environments
- `ui/`：provider 内联面板（bridge 协议，无 loopback 服务）
- `locale/`：zh / en 文案（`auth.action`、checkin、护栏提示）
- `scripts/check.mjs`：交付门禁（manifest、装配、卫生、能力声明、UA 门禁）
- `scripts/check-ua.mjs`：WAF UA 专项门禁
- `scripts/doctor.mjs`：只读诊断（凭据到期、缓存槽位、本机用量、护栏状态）
- `tests/`：node:test 行为测试

## 硬性约束

1. 不改厂家协议事实（端点、签名算法、字段名、错误码）。
2. 不引入未公开调试端口、不读/写用户日常浏览器配置；隔离浏览器只用 `mkdtemp` 临时 profile。
3. 凭据/Token 不进日志、不进 URL、不落明文到仓库；缓存文件 `0600` 原子写。
4. `auth.refresh` 任何「暂失败」必须 throw `signIn:"kept"`，绝不返回 `type:"success"`。
5. 上游出站必须显式官方 UA（`CHAT_USER_AGENT` / `OA_UA`），禁止 `magpie/`、`node/`、`undici`。
6. `usage.actions` 恰 4 个（宿主硬截前 4 个）；`checkin` 必须带 `until`（北京 0 点）。
7. 所有新开关必须显式给默认值（`magpie.options` 只是编辑器示例）。
8. `src/chat.mjs` 的 `stop` 一律删除（大陆站非空 `stop` 必 400）。
9. `OfficeAce` 内部 id / 必 404 id（`OA_NEVER_MODEL_IDS`）绝不进任何目录。
10. 提交前必须：`node scripts/check.mjs`、`node scripts/check-ua.mjs`、`node --test tests/*.test.mjs` 全绿。

## 模块边界

- `index.mjs` 只做编排：读选项、构建目录、注册方法/动作、转调 `src/*`。
- `src/chat.mjs` 只做协议改写与流看门狗；不读宿主配置。
- `src/officeace.mjs` 只做 OfficeAce 域（CLAW/SUB/MaaS）；`index.mjs` 负责合并成一张卡。
- `src/localusage.mjs` 只记录本机统计，不参与任何额度判断。
- `src/riskguard.mjs` 只管连续错误冷却，不缓存爽约请求。

## 发版

1. 改版本号（`package.json`）、补 `CHANGELOG.md`。
2. 跑三道门禁。
3. `git commit` → `git tag vX.Y.Z` → 推送 → `gh release create`。
4. `magpie plugin add github:nircikt/magpie-codearts#<sha>` 装机并 `magpie plugin ls` 验证。
