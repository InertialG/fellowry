import type { Server } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { Access } from './access.ts'
import { readConfig } from './config.ts'
import { Engine } from './engine.ts'
import { createApp } from './http.ts'
import { Live } from './live.ts'
import { DEEPSEEK_MODELS, deepseekProvider } from './deepseek.ts'
import { SIMULATED_MODELS, routeByModel, simulatedProvider, type ModelProfile } from './provider.ts'
import { lockDatabase, openDatabase } from './schema.ts'
import { Store } from './store.ts'
import { SUBQ_DECIDER, subqProvider } from './subq.ts'

/** 停止时留给未完成请求的时间，须短于容器平台强制结束前的等待（通常 10 秒以上）。 */
const SHUTDOWN_MS = 3000

function fail(error: unknown): never {
  console.error(`无法启动：${error instanceof Error ? error.message : error}`)
  process.exit(1)
}

function open(path: string, models: readonly ModelProfile[], quietMs: number, decider: ModelProfile | null): { db: DatabaseSync; store: Store } {
  // 拿到独占锁后才能处理遗留请求，否则会中断另一个进程正在进行的回答。
  const lock = lockDatabase(path)
  process.on('exit', () => lock.close())
  const db = openDatabase(path)
  const store = new Store(db, models, quietMs, decider)
  const interrupted = store.interruptActiveTurns()
  if (interrupted > 0) console.log(`上次退出时有 ${interrupted} 轮未完成，已标为中断`)
  return { db, store }
}

/** 收到停止信号后不再接受新请求，把未完成的回答标为中断，再关闭数据库退出。 */
function stopOnSignal(app: Server, db: DatabaseSync, store: Store, engine: Engine, live: Live): void {
  let stopping = false
  const finish = () => {
    // 以下全部同步执行，中途不会有新的回答写入。
    const interrupted = store.interruptActiveTurns()
    db.close()
    console.log(`Fellowry 已停止，${interrupted} 轮未完成的回答标为中断`)
    process.exit(0)
  }
  const stop = () => {
    if (stopping) return
    stopping = true
    engine.close()
    app.close(finish)
    live.close()
    setTimeout(finish, SHUTDOWN_MS)
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
}

try {
  const config = readConfig(process.env)
  const { deepseek, subqKey } = config
  if (!deepseek) console.log('未设置 DEEPSEEK_API_KEY，只能使用模拟模型')
  // 排在最前的是新成员的默认模型。
  const routes = [
    ...(deepseek ? [{ models: DEEPSEEK_MODELS, provider: deepseekProvider(deepseek.apiKey, deepseek.baseUrl) }] : []),
    { models: SIMULATED_MODELS, provider: simulatedProvider() },
  ]
  const { db, store } = open(config.database, routes.flatMap((route) => route.models), config.quietMs, subqKey === null ? null : SUBQ_DECIDER)
  const live = new Live()
  const engine = new Engine(store, routeByModel([
    ...routes, ...(subqKey === null ? [] : [{ models: [SUBQ_DECIDER], provider: subqProvider(subqKey) }]),
  ]), live)
  const app = createApp(store, engine, live, fileURLToPath(new URL('../dist', import.meta.url)), {
    publicHostname: config.publicHostname,
    access: config.access && new Access(config.access),
  })
  app.on('error', fail)
  stopOnSignal(app, db, store, engine, live)
  // 处理重启前没做完的总结。
  engine.sync()
  app.listen(config.port, config.host, () => {
    const address = app.address()
    const port = typeof address === 'object' ? address?.port : address
    console.log(`Fellowry 已启动：http://${config.host.includes(':') ? `[${config.host}]` : config.host}:${port}`)
  })
} catch (error) {
  fail(error)
}
