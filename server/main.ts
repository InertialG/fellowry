import { fileURLToPath } from 'node:url'
import { Engine } from './engine.ts'
import { createApp } from './http.ts'
import { simulatedProvider } from './provider.ts'
import { openDatabase } from './schema.ts'
import { Store } from './store.ts'

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url))
const store = new Store(openDatabase(process.env.FELLOWRY_DB ?? at('../data/fellowry.db')))
const app = createApp(store, new Engine(store, simulatedProvider()), at('../dist'))

app.on('error', (error) => {
  console.error(`无法启动：${error.message}`)
  process.exit(1)
})
// 占到端口后才处理遗留请求，避免误启动的第二个进程中断正在工作的实例。
app.listen(Number(process.env.PORT ?? 4310), '127.0.0.1', () => {
  const interrupted = store.interruptActiveTurns()
  if (interrupted > 0) console.log(`上次退出时有 ${interrupted} 轮未完成，已标为中断`)
  const address = app.address()
  console.log(`Fellowry 已启动：http://127.0.0.1:${typeof address === 'object' ? address?.port : address}`)
})
