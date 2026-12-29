import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { api, ApiError, LoginExpired, type State } from './api.ts'
import { ExperiencePage } from './experiences.tsx'
import { MemberPage } from './MemberPage.tsx'
import { ThreadPage } from './ThreadPage.tsx'
import { hasMouse } from './ui.tsx'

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
  const [creating, setCreating] = useState(false)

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

  const pageTitle = view?.kind === 'thread' ? state?.threads.find((thread) => thread.id === view.id)?.title
    : view?.kind === 'member' ? state?.agents.find((agent) => agent.id === view.id)?.name
      : view?.kind === 'experiences' ? '经验' : undefined
  useEffect(() => { document.title = pageTitle ? `${pageTitle} · Fellowry` : 'Fellowry' }, [pageTitle])
  // 讨论页自己定位到最新消息，其他页面从头看起。
  useEffect(() => { if (view?.kind !== 'thread') window.scrollTo(0, 0) }, [view?.kind, view?.id])

  // 在新标签页登录，本页未保存的内容不会丢；登录后本页会自行恢复。
  const expiredNotice = expired && (
    <p role="alert" className="error">登录已过期。<a href="/" target="_blank" rel="noreferrer">重新登录</a>后回到本页即可继续。</p>
  )

  if (!state) return <div className="empty">{expiredNotice || (offline ? '连接不上服务，正在重试。' : '正在读取。')}</div>

  const createThread = async (event: FormEvent) => {
    event.preventDefault()
    if (creating) return
    setCreating(true)
    await act(async () => {
      const thread = await api<{ id: string }>('POST', '/threads', { title })
      setTitle((current) => (current === title ? '' : current))
      location.hash = `thread/${thread.id}`
    })
    setCreating(false)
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
    <>
      {(expiredNotice || error || offline) && (
        <div className="notices">
          {expiredNotice}
          {(error || offline) && (
            <p role="alert" className="error">
              {error || '连接不上服务，正在重试。'}
              {error && <button onClick={() => setError('')}>知道了</button>}
            </p>
          )}
        </div>
      )}
      <div className={view ? 'layout viewing' : 'layout'}>
        <nav>
          <h1>Fellowry</h1>
          <h2>讨论</h2>
          <form className="row" onSubmit={createThread}>
            <input aria-label="新讨论的主题" placeholder="想讨论什么？" autoFocus={!view && hasMouse()} maxLength={100} value={title} onChange={(event) => setTitle(event.target.value)} />
            <button className="primary" disabled={!title.trim() || creating}>新建</button>
          </form>
          {state.threads.length === 0 && <p className="hint">写下一个主题，新建后邀请成员加入，就可以开始提问。</p>}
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
          {view?.kind === 'thread' && <ThreadPage key={view.id} id={view.id} messageId={view.messageId} state={state} act={act} />}
          {view?.kind === 'experiences' && <ExperiencePage state={state} act={act} />}
          {member && <MemberPage key={member.id} agent={member} state={state} act={act} />}
          {view?.kind === 'member' && !member && <p className="empty">找不到这位成员。<a href="#">返回列表</a></p>}
          {!view && <Welcome />}
        </main>
      </div>
    </>
  )
}

function Welcome() {
  return (
    <div className="welcome">
      <h2>和一支会成长的 AI 团队一起工作</h2>
      <ol>
        <li><strong>新建讨论</strong><span>每个主题一个讨论，内容互不相通。</span></li>
        <li><strong>邀请成员并提问</strong><span>可以找合作过的成员，也可以邀请新成员。同一位成员能同时参与多个讨论。</span></li>
        <li><strong>保存经验</strong><span>把有用的做法存下来，教给所有成员，或只留给一位。下次提问时会自动带上，发送前可以取消。</span></li>
      </ol>
    </div>
  )
}
