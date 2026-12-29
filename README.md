# Fellowry

可以长期一起工作的 AI 团队。产品定义见[产品方案 v1.1](docs/product/product-v1.1.md)，设计见[技术架构](docs/architecture/architecture-v1.md)。

## 现在能做什么

产品方案的阶段一和阶段二：

- 创建成员、重复邀请、指定成员回答、固定背景、同一成员同时参与多个讨论、停止、重启后恢复。
- 从消息或经验页保存经验，指定给所有成员或某一位。发送前查看并取消本次带入的经验，发送后查看实际提供了哪些。
- 归档和恢复讨论，删除讨论、成员和经验。删除前列出受影响的经验。

成员的回答可由 DeepSeek 生成。没有配置密钥时只能使用模拟模型，不发出模型请求。决策模型和独立作答尚未接入。

## 运行

需要 Node.js 24 或更高版本。

```sh
npm install
npm run build
npm start        # http://127.0.0.1:4310
```

数据保存在 `data/fellowry.db`，可用环境变量 `FELLOWRY_DB` 和 `PORT` 修改位置与端口。默认只监听本机，不需要登录。

旧版本的数据库会在启动时自动升级，数据保留。升级后不能再用旧程序打开。

试用记录在 `/api/trial`，只有 ID 和数量，不含正文。

开发时分别运行 `npm run dev:server` 和 `npm run dev:web`，打开后者给出的地址。

手动制造乱序：在一个讨论里问「[延迟 8] 问题」，再到另一个讨论里问「[延迟 2] 问题」。写「[失败]」会模拟模型报错。

## 接入 DeepSeek

```sh
DEEPSEEK_API_KEY=... npm start
```

设置后，新成员默认使用 `deepseek-flash`，也可在成员页改为 `deepseek-v4-pro`。已有成员保持原来的模型，需要自己到成员页改选。第一次发送前，页面会说明哪些内容将发给 DeepSeek 以及它的数据政策，确认后才能发送。

- 密钥只从环境变量读取，不会返回给页面，也不写入数据库或日志。
- 以非思考模式调用，单次回答最多 4,096 token、90 秒。达到长度上限时保留已有内容，并在末尾注明中断。
- 失败不自动重试，页面显示原因，由你决定是否重新发送。
- 去掉密钥后，使用 DeepSeek 的成员不能回答，改选模型后恢复。

## 部署

供其他机器访问时，服务须放在 HTTPS 反向代理和 [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/) 之后。谁能登录由 Access 的策略决定，应用自己不设密码，只核对 Access 附在每个请求上的签名凭据和邮箱。

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `FELLOWRY_HOST` | `127.0.0.1` | 监听地址，镜像内为 `0.0.0.0` |
| `PORT` | `4310` | 监听端口 |
| `FELLOWRY_DB` | `data/fellowry.db` | 数据库文件，镜像内为 `/data/fellowry.db` |
| `FELLOWRY_PUBLIC_URL` | 无 | 对外地址，如 `https://app.example`。代理须原样转发 `Host` |
| `FELLOWRY_ACCESS_TEAM_URL` | 无 | Access 团队地址，如 `https://team.cloudflareaccess.com` |
| `FELLOWRY_ACCESS_AUD` | 无 | 该 Access 应用的 AUD 标签 |
| `FELLOWRY_ACCESS_EMAILS` | 无 | 允许的邮箱，用逗号分隔 |
| `DEEPSEEK_API_KEY` | 无 | DeepSeek 密钥。不设时服务照常启动，只能用模拟模型 |
| `DEEPSEEK_BASE_URL` | `https://api.deepseek.com` | 部署时不用设。只接受官方地址，或测试用的本机 `http` 地址 |

监听非本机地址或设置了对外地址时，三个 `ACCESS` 变量缺一个就拒绝启动。核对需要能从服务器访问 Access 团队地址；取不到公钥时拒绝请求，不会放行。

- **镜像**：`docker build -t fellowry .`。合并到 `main` 后，CI 会发布 `ghcr.io/inertialg/fellowry:<提交编号>`（linux/amd64）。
- **权限**：以 uid 10001 运行，支持只读根文件系统，只需 `/data` 可写。
- **健康检查**：`GET /healthz`，不需要凭据，不核对 `Host`，不返回数据。
- **停止**：收到 `SIGTERM` 后最多等 3 秒，把未完成的回答标为中断，关闭数据库后退出。
- **更新**：同一数据库同时只能有一个进程，须先停旧实例再启动新实例（Kubernetes 用 `Recreate`）。
- **备份**：正常停止后，复制 `fellowry.db` 一个文件即可。

## 检查

```sh
npm run typecheck
npm test
npm run build && npm run test:ui   # 用本机 Chrome，或以 CHROME_PATH 指定 Chromium
```

## 代码

| 位置 | 内容 |
|---|---|
| `core/controller.ts` | 发言调度策略，纯函数。自动选人的规则已有测试，服务端尚未启用 |
| `core/request.ts` | 组装一次成员请求，纯函数 |
| `server/store.ts` | 数据库事务。版本核对、停止、失效和发布都在这里 |
| `server/engine.ts` | 调用模型、超时和取消 |
| `server/provider.ts` | 模型接口、失败分类与模拟模型 |
| `server/deepseek.ts` | 调用 DeepSeek |
| `server/http.ts` | 本机接口与静态页面 |
| `server/access.ts` | 核对 Cloudflare Access 的签名身份 |
| `server/config.ts` | 读取并核对环境变量 |
| `web/` | 页面 |
