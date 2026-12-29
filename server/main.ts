import { fileURLToPath } from 'node:url'
import { Engine } from './engine.ts'
import { createApp } from './http.ts'
import { simulatedProvider } from './provider.ts'
import { lockDatabase, openDatabase } from './schema.ts'
import { Store } from './store.ts'

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url))

function fail(error: unknown): never {
  console.error(`无法启动：${error instanceof Error ? error.message : error}`)
  process.exit(1)
}

function openStore(path: string): Store {
  // 拿到独占锁后才能处理遗留请求，否则会中断另一个进程正在进行的回答。
  const lock = lockDatabase(path)
  process.on('exit', () => lock.close())
  const store = new Store(openDatabase(path))
  const interrupted = store.interruptActiveTurns()
  if (interrupted > 0) console.log(`上次退出时有 ${interrupted} 轮未完成，已标为中断`)
  return store
}

try {
  const store = openStore(process.env.FELLOWRY_DB ?? at('../data/fellowry.db'))
  const app = createApp(store, new Engine(store, simulatedProvider()), at('../dist'))
  app.on('error', fail)
  app.listen(Number(process.env.PORT ?? 4310), '127.0.0.1', () => {
    const address = app.address()
    console.log(`Fellowry 已启动：http://127.0.0.1:${typeof address === 'object' ? address?.port : address}`)
  })
} catch (error) {
  fail(error)
}
