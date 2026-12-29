import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { api, ApiError, LoginExpired, type State } from './api.ts'
import { ExperiencePage } from './experiences.tsx'
import { MemberPage } from './MemberPage.tsx'
import { ThreadPage } from './ThreadPage.tsx'

type View = { kind: 'thread' | 'member'; id: string; messageId?: string } | { kind: 'experiences'; id: '' } | null

/** 刷新后回到原来的页面。 */
function viewFromHash(): View {
  if (location.hash === '#experiences') return { kind: 'experiences', id: '' }
  const match = /^#(thread|member)\/([\w-]+)(?:\/([\w-]+))?$/.exec(location.hash)
  return match ? { kind: match[1] as 'thread' | 'member', id: match[2]!, messageId: match[3] } : null
}

export function App() {
  const [state, setState] = useState<State | null>(null)
  const [view, setView] = useState(viewFromHash)
  const [error, setError] = useState('')
  const [offline, setOffline] = useState(false)
  const [expired, setExpired] = useState(false)
  const [title, setTitle] = useState('')

  const refresh = useCallback(async () => {
    try {
      setState(await api<State>('GET', '/state'))
      setExpired(false)
      setOffline(false)
    } catch (cause) {
      setExpired(cause instanceof LoginExpired)
      setOffline(!(cause instanceof LoginExpired))
    }
  }, [])

  useEffect(() => {
    void refresh()
    const timer = setInterval(refresh, 1000)
    const onHash = () => { setView(viewFromHash()); setError('') }
    window.addEventListener('hashchange', onHash)
    return () => { clearInterval(timer); window.removeEventListener('hashchange', onHash) }
  }, [refresh])

  /** 执行一次用户操作，把失败原因显示在页面上。返回是否成功。 */
  const act = useCallback(async (work: () => Promise<unknown>) => {
    try {
      await work()
      setError('')
      await refresh()
      return true
    } catch (cause) {
      // 登录过期时另有提示，重新登录后会自动消失。
      if (cause instanceof LoginExpired) setExpired(true)
      else setError(cause instanceof ApiError ? cause.message : '连接不上服务，请确认它仍在运行')
      return false
    }
  }, [refresh])

  // 在新标签页登录，本页未保存的内容不会丢；登录后本页会自行恢复。
  const expiredNotice = expired && (
    <p role="alert" className="error">登录已过期。<a href="/" target="_blank" rel="noreferrer">重新登录</a>后回到本页即可继续。</p>
  )

  if (!state) return <div className="empty">{expiredNotice || (offline ? '连接不上服务，正在重试。' : '正在读取。')}</div>

  const createThread = (event: FormEvent) => {
    event.preventDefault()
    void act(async () => {
      const thread = await api<{ id: string }>('POST', '/threads', { title })
      setTitle((current) => (current === title ? '' : current))
      location.hash = `thread/${thread.id}`
    })
  }
  const archived = state.threads.filter((thread) => thread.archivedAt !== null)
  const threadLink = (thread: State['threads'][number]) => (
    <a key={thread.id} href={`#thread/${thread.id}`} aria-current={view?.id === thread.id ? 'page' : undefined}>
      {thread.title}
      {thread.workingAgentId && (
        <small className="working">{state.agents.find((agent) => agent.id === thread.workingAgentId)?.name}正在回答</small>
      )}
    </a>
  )
  const member = view?.kind === 'member' ? state.agents.find((agent) => agent.id === view.id) : undefined

  return (
    <div className="layout">
      <nav>
        <h1>Fellowry</h1>
        <h2>讨论</h2>
        <form className="row" onSubmit={createThread}>
          <input aria-label="新讨论的主题" placeholder="新讨论的主题" maxLength={100} value={title} onChange={(event) => setTitle(event.target.value)} />
          <button disabled={!title.trim()}>新建</button>
        </form>
        {state.threads.filter((thread) => thread.archivedAt === null).map(threadLink)}
        {archived.length > 0 && <details><summary>已归档 {archived.length} 个</summary>{archived.map(threadLink)}</details>}
        <h2>成员</h2>
        {state.agents.length === 0 && <p className="hint">在讨论里邀请后会出现在这里。</p>}
        {state.agents.map((agent) => {
          const working = state.threads.filter((thread) => thread.workingAgentId === agent.id).length
          return (
            <a key={agent.id} href={`#member/${agent.id}`} aria-current={view?.id === agent.id ? 'page' : undefined}>
              {agent.name}
              {working > 0 && <small className="working">正在 {working} 个讨论中工作</small>}
            </a>
          )
        })}
        <h2>积累</h2>
        <a href="#experiences" aria-current={view?.kind === 'experiences' ? 'page' : undefined}>经验（{state.experiences.length}）</a>
      </nav>
      <main>
        {expiredNotice}
        {(error || offline) && <p role="alert" className="error">{error || '连接不上服务，正在重试。'}</p>}
        {view?.kind === 'thread' && <ThreadPage key={view.id} id={view.id} messageId={view.messageId} state={state} act={act} />}
        {view?.kind === 'experiences' && <ExperiencePage state={state} act={act} />}
        {member && <MemberPage key={member.id} agent={member} state={state} act={act} />}
        {!view && <p className="empty">新建一个讨论，再邀请成员加入。</p>}
      </main>
    </div>
  )
}
