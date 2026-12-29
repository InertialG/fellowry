# Fellowry

可以长期一起工作的 AI 团队。产品定义见[产品方案 v1.1](docs/product/product-v1.1.md)，设计见[技术架构](docs/architecture/architecture-v1.md)。

## 现在能做什么

产品方案的阶段一和阶段二：

- 创建成员、重复邀请、指定成员回答、固定背景、同一成员同时参与多个讨论、停止、重启后恢复。
- 从消息或经验页保存经验，指定给所有成员或某一位。发送前查看并取消本次带入的经验，发送后查看实际提供了哪些。
- 归档和恢复讨论，删除讨论、成员和经验。删除前列出受影响的经验。

目前只接模拟模型，不发出网络请求。决策模型和独立作答尚未接入。

## 运行

需要 Node.js 24 或更高版本。

```sh
npm install
npm run build
npm start        # http://127.0.0.1:4310
```

数据保存在 `data/fellowry.db`，可用环境变量 `FELLOWRY_DB` 和 `PORT` 修改位置与端口。服务没有登录，只监听本机。

旧版本的数据库会在启动时自动升级，数据保留。升级后不能再用旧程序打开。

试用记录在 `/api/trial`，只有 ID 和数量，不含正文。

开发时分别运行 `npm run dev:server` 和 `npm run dev:web`，打开后者给出的地址。

手动制造乱序：在一个讨论里问「[延迟 8] 问题」，再到另一个讨论里问「[延迟 2] 问题」。写「[失败]」会模拟模型报错。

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
| `server/http.ts` | 本机接口与静态页面 |
| `web/` | 页面 |
