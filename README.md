# Fellowry

可以长期一起工作的 AI 团队。产品定义见[产品方案 v1.1](docs/product/product-v1.1.md)，设计见[技术架构](docs/architecture/architecture-v1.md)。

## 现在能做什么

- **从问题开始**：在首页写下想聊的，选好请谁来，一步开始讨论。有六个现成的角色，也可以自己写。
- **多人接话**：几位成员在同一个讨论里依次回答，看得到彼此说了什么，每次提问最多三次发言。可以用 @名字 只请一位，随时能插话或停下。回答逐字显示，停下时保留已经说出的部分。
- **知道的人主动开口**：没被请到的成员，会带着自己在另一个讨论里的上下文，判断要不要说。知道一件会改变眼前决定的事才举手，否则保持安静。每次发言后都能看到谁没说、为什么。首页有一个可以直接点的示例。
- **久睡后能跟上**：讨论停下来时记下事实和决定。很久没参与的成员靠要点加最近几条补课，不逐条读原文。
- **经验自动形成**：讨论安静 90 秒后，从你的反馈里总结以后还用得上的做法，记下来源，下次自动带上。每一条都能修改、撤回或删除。
- **看得见的成长**：成员页列出参与过的讨论、学到的经验和用过多少次。邀请老成员时直接看到 TA 会带来什么。
- 同一成员可同时参与多个讨论。讨论可归档、恢复和删除，重启后内容都在。

成员的回答由 DeepSeek 生成。没有配置密钥时只能使用模拟模型，不发出模型请求。

## 运行

需要 Node.js 24 或更高版本。

```sh
npm install
npm run build
npm start        # http://127.0.0.1:4310
```

数据保存在 `data/fellowry.db`，可用环境变量 `FELLOWRY_DB` 和 `PORT` 修改位置与端口。默认只监听本机，不需要登录。

旧版本的数据库会在启动时自动升级，数据保留。升级后不能再用旧程序打开。

开发时分别运行 `npm run dev:server` 和 `npm run dev:web`，打开后者给出的地址。

使用模拟模型时，在问题里写「[延迟 8]」可指定回答用几秒，写「[失败]」会模拟报错。含有「以后」「记住」等字样的话会被总结成经验。

## 接入 DeepSeek

```sh
DEEPSEEK_API_KEY=... npm start
```

设置后，新成员默认使用 `deepseek-flash`，也可在成员页改为 `deepseek-v4-pro`。已有成员保持原来的模型，需要自己到成员页改选。第一次发送前，页面会说明哪些内容将发给 DeepSeek 以及它的数据政策，确认后才能发送。

- 密钥只从环境变量读取，不会返回给页面，也不写入数据库或日志。
- 每次提问至少调用一次。讨论里有多位成员时，每次发言前还要调用一次来决定谁接话，每次提问另有最多 4 位成员各调用一次来判断要不要主动开口；讨论停下来后再调用一次来总结。
- 以非思考模式调用，单次回答最多 4,096 token、180 秒。达到长度上限时保留已有内容，并在末尾注明中断。
- 成员回答失败不自动重试，页面显示原因，由你决定是否重新发送。选人失败会直接请一位成员回答，总结经验失败会自动再试几次。
- 去掉密钥后，使用 DeepSeek 的成员不能回答，改选模型后恢复。

## 专门的打分模型

设置 `SUBQ_API_KEY` 后，改由 SubQ Snap 给“谁该接着说”打分，更快也更便宜。它只看讨论的公开内容。没有密钥或调用失败时，由成员所用的供应商打分。第一次使用前同样要在页面上确认。

## 用真实模型回放

```sh
DEEPSEEK_API_KEY=... SUBQ_API_KEY=... node server/replay.ts 3
```

用 `server/scenes.ts` 里编的 8 个情境，统计该说时有没有说、该安静时有没有多说、费用和缓存命中，并与“只有会控”“检索要点”“一个 AI 带全部原文”对照。不读写数据库。各跑 3 次约调用 DeepSeek 192 次、SubQ 24 次。

`server/replay-long.ts` 用另外 10 个情境，在很长的历史上比较成员自己判断、一个 AI 带全部原文、检索原文。怎样的结果算不值得做，事先写在文件开头。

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
| `FELLOWRY_QUIET_SECONDS` | `90` | 讨论安静多少秒后总结经验 |
| `DEEPSEEK_API_KEY` | 无 | DeepSeek 密钥。不设时服务照常启动，只能用模拟模型 |
| `SUBQ_API_KEY` | 无 | SubQ 密钥。不设时由成员所用的供应商给候选打分 |
| `DEEPSEEK_BASE_URL` | `https://api.deepseek.com` | 部署时不用设。只接受官方地址，或测试用的本机 `http` 地址 |

监听非本机地址或设置了对外地址时，三个 `ACCESS` 变量缺一个就拒绝启动。核对需要能从服务器访问 Access 团队地址；取不到公钥时拒绝请求，不会放行。

- **镜像**：`docker build -t fellowry .`。合并到 `main` 后，CI 会发布 `ghcr.io/inertialg/fellowry:<提交编号>`（linux/amd64）。
- **权限**：以 uid 10001 运行，支持只读根文件系统，只需 `/data` 可写。
- **代理**：回答通过 `/api/events` 逐段推送（SSE），代理不能缓冲这个地址。推送不通时页面仍会每 5 秒读取一次，只是看不到逐字显示。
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
| `core/controller.ts` | 发言调度策略和对选人结果的校验，纯函数 |
| `core/request.ts` | 成员回答的提示，纯函数 |
| `core/decide.ts` | 给候选打分的提示和问题 |
| `core/raise.ts` | 成员判断要不要举手，以及举手后发言的提示 |
| `core/reflect.ts` | 总结经验和记下要点的提示，以及对结果的校验 |
| `core/select.ts` | 经验放不下时挑选带哪些 |
| `server/store.ts` | 数据库事务。版本核对、停止、失效和发布都在这里 |
| `server/engine.ts` | 调用模型、超时、取消，以及到时间总结经验 |
| `server/live.ts` | 向页面推送变化和正在生成的正文 |
| `server/provider.ts` | 模型接口、失败分类与模拟模型 |
| `server/deepseek.ts` / `server/subq.ts` | 调用 DeepSeek 和 SubQ |
| `server/demo.ts` | 首页的示例讨论 |
| `server/replay*.ts` / `server/scenes*.ts` | 用真实模型回放编好的情境 |
| `server/http.ts` | 本机接口与静态页面 |
| `server/access.ts` | 核对 Cloudflare Access 的签名身份 |
| `server/config.ts` | 读取并核对环境变量 |
| `web/` | 页面。组件用 Radix 和 Tailwind，放在 `web/components/` |
