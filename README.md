# Fellowry

一组 AI 成员和你同时聊几件事。你说一句，每个人都先在心里过一遍，该说的自己开口，没说出口的你也看得到。

做法是把“分支”用在每位成员的记忆上：每人只有一条跨所有讨论的主干，每次想事情都从末端分一支，说了就并回，没说就丢掉。前面的内容不变，能命中模型的前缀缓存，所以让每个人都想一遍也很便宜。设计见[技术方案](docs/architecture/branch-core.md)。`docs/product` 里是更早的产品方案，和现在的版本不一致。

## 现在能做什么

- **自己开口**：主持人看公开内容安排谁来说。同时，每位成员按自己在别处知道的事判断要不要开口，并写明依据来自哪个讨论。首页有一个可以直接点的示例。
- **没说出口的也看得到**：每次提问后显示谁想过什么、为什么没说。可以让 TA 说出来，也可以回到那一刻另开一个讨论。
- **随处分出去**：从任意一条发言另开讨论，两边之后互不影响。
- **多想几种**：一位成员从同一处给出三种不同的想法，你挑一种接着聊。
- **看得见的记忆**：成员页画出主干和每一条旁枝，写明读了多少、多少来自缓存。可以整理成笔记，也可以让 TA 忘掉某一段。
- **久别能跟上**：很久没来的成员只读公共记录和最近几条，不重读全部历史。
- 用 @名字 只请一位，随时能插话或停下，停下时保留已经说出的部分。重启后内容都在。

成员的回答由 DeepSeek 生成。没有配置密钥时只能使用模拟模型，不发出模型请求。

## 运行

需要 Node.js 24 或更高版本。

```sh
npm install
npm run build
npm start        # http://127.0.0.1:4310
```

数据保存在 `data/fellowry.db`，可用环境变量 `FELLOWRY_DB` 和 `PORT` 修改位置与端口。默认只监听本机，不需要登录。

旧版本的数据库会在启动时自动升级，成员保留，旧讨论和经验留在数据库里但不再显示。升级后不能再用旧程序打开。

开发时分别运行 `npm run dev:server` 和 `npm run dev:web`，打开后者给出的地址。

使用模拟模型时，在问题里写「[延迟 8]」可指定回答用几秒，写「[失败]」会模拟报错。

## 接入 DeepSeek

```sh
DEEPSEEK_API_KEY=... npm start
```

设置后，新成员默认使用 `deepseek-flash`，也可在成员页改为 `deepseek-v4-pro`。已有成员保持原来的模型，需要自己到成员页改选。第一次发送前，页面会说明哪些内容将发给 DeepSeek 以及它的数据政策，确认后才能发送。

- 密钥只从环境变量读取，不会返回给页面，也不写入数据库或日志。
- 会发送一位成员的整条记忆，包括 TA 在其他讨论里读到和说过的话。
- 讨论里有几位成员时，没有点名的一次提问大约调用：每位成员各判断一次，每次发言前选一次人，最多三次发言，最后更新一次公共记录。成员的记忆约 48,000 token 时再调用一次来整理。
- 以非思考模式调用，单次发言最多 4,096 token、180 秒。达到长度上限时保留已有内容，并在末尾注明中断。
- 供应商报忙或连接失败、且还没有正文时，自动重试一次。其他失败显示原因，由你决定是否重来。
- 去掉密钥后，使用 DeepSeek 的成员不能回答，改选模型后恢复。

## 专门的打分模型

设置 `SUBQ_API_KEY` 后，改由 SubQ Snap 给“谁该接着说”打分，更快也更便宜。它只看讨论的公开内容。没有密钥或调用失败时，由成员所用的供应商打分。第一次使用前同样要在页面上确认。

## 用真实模型试跑

```sh
npx rolldown server/trial.ts --platform node --format esm -o trial.mjs
DEEPSEEK_API_KEY=... node trial.mjs > 结果.txt 2> 材料.txt
```

用 `server/scenes.ts` 里编的情境，统计缓存命中、费用，以及该说时有没有说、该安静时有没有多说。不读写数据库，约调用 300 次，费用约 0.2 美元，到 400 次或 0.5 美元会自己停下。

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
| `core/trunk.ts` | 主干和分支：每次唤醒给什么、要做什么，以及核对成员的判断。纯函数 |
| `core/controller.ts` / `core/decide.ts` | 会控：发言调度、给候选打分的提示和校验 |
| `core/record.ts` | 更新公共记录的提示和校验 |
| `server/store.ts` | 数据库事务。并回、整理、忘掉和分出讨论都在这里 |
| `server/engine.ts` | 一轮怎么走：两路同时开始、调用模型、超时和取消 |
| `server/live.ts` | 向页面推送变化和正在生成的正文 |
| `server/provider.ts` | 模型接口、失败分类与模拟模型 |
| `server/deepseek.ts` / `server/subq.ts` | 调用 DeepSeek 和 SubQ |
| `server/demo.ts` | 首页的示例讨论 |
| `server/trial.ts` / `server/scenes.ts` | 用真实模型试跑编好的情境 |
| `server/http.ts` | 本机接口与静态页面 |
| `server/access.ts` | 核对 Cloudflare Access 的签名身份 |
| `server/config.ts` | 读取并核对环境变量 |
| `web/` | 页面。组件用 Radix 和 Tailwind，放在 `web/components/` |
