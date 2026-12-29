import { Leaf, LibraryBig, Menu as MenuIcon, Plus } from 'lucide-react'
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Toaster, toast } from 'sonner'
import { ConsentDialog } from './actions.tsx'
import { api, ApiError, LoginExpired, type Act, type State } from './api.ts'
import { Avatar, Button, cn, Drawer } from './components/ui.tsx'
import { ExperiencePage } from './ExperiencePage.tsx'
import { HomePage } from './HomePage.tsx'
import { connect, useServer } from './live.ts'
import { MemberPage } from './MemberPage.tsx'
import { ThreadPage } from './ThreadPage.tsx'

type View = { kind: 'home' | 'thread' | 'member' | 'experiences'; id: string; messageId?: string }

/** 刷新后回到原来的页面。#new/成员 表示和这位成员新开一个讨论。 */
function viewFromHash(): View {
  if (location.hash === '#experiences') return { kind: 'experiences', id: '' }
  const match = /^#(thread|member|new)\/([\w-]+)(?:\/([\w-]+))?$/.exec(location.hash)
  if (!match) return { kind: 'home', id: '' }
  return { kind: match[1] === 'new' ? 'home' : match[1] as 'thread' | 'member', id: match[2]!, messageId: match[3] }
}

const readState = () => api<State>('GET', '/state')

export function App() {
  const [view, setView] = useState(viewFromHash)
  const [trouble, setTrouble] = useState<'' | 'expired' | 'offline'>('')
  const [browsing, setBrowsing] = useState(false)
  const onError = useCallback((cause: unknown) => setTrouble(cause instanceof LoginExpired ? 'expired' : 'offline'), [])
  const [state, refresh] = useServer(readState, onError)
  useEffect(() => { if (state) setTrouble('') }, [state])

  useEffect(() => connect(), [])
  useEffect(() => {
    const onHash = () => { setView(viewFromHash()); setBrowsing(false) }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  /** 执行一次用户操作，把失败原因告诉用户。 */
  const act = useCallback<Act>(async (work) => {
    try {
      await work()
      await refresh()
      return true
    } catch (cause) {
      if (cause instanceof LoginExpired) setTrouble('expired')
      else toast.error(cause instanceof ApiError ? cause.message : '连接不上服务，请稍后再试')
      return false
    }
  }, [refresh])

  const member = view.kind === 'member' ? state?.agents.find((agent) => agent.id === view.id) : undefined
  const title = view.kind === 'thread' ? state?.threads.find((thread) => thread.id === view.id)?.title
    : view.kind === 'experiences' ? '经验库' : member?.name
  useEffect(() => { document.title = title ? `${title} · Fellowry` : 'Fellowry' }, [title])

  // 在新标签页登录，本页未保存的内容不会丢；登录后本页会自行恢复。
  const notice = trouble === 'expired'
    ? <>登录已过期。<a className="underline underline-offset-4" href="/" target="_blank" rel="noreferrer">重新登录</a>后回到本页即可继续。</>
    : trouble === 'offline' ? '连接不上服务，正在重试。' : null

  if (!state) return <div className="grid h-dvh place-items-center p-6 text-sm text-muted-foreground"><p role="status">{notice ?? '正在读取'}</p></div>

  const openMenu = (
    <Button variant="ghost" size="icon" className="-ml-2 md:hidden" aria-label="打开菜单" onClick={() => setBrowsing(true)}><MenuIcon className="size-5!" /></Button>
  )
  return (
    <div className="flex h-dvh flex-col">
      {notice && <p role="alert" className="shrink-0 bg-danger px-4 py-2 text-center text-sm text-background">{notice}</p>}
      <div className="flex min-h-0 flex-1">
        <aside className="hidden w-68 shrink-0 border-r bg-panel md:block"><Sidebar state={state} view={view} /></aside>
        <Drawer side="left" open={browsing} onClose={() => setBrowsing(false)} title="菜单"><Sidebar state={state} view={view} /></Drawer>
        <main className="min-w-0 flex-1">
          {view.kind === 'home' && <HomePage key={view.id} state={state} act={act} memberId={view.id} menu={openMenu} />}
          {view.kind === 'thread' && <ThreadPage key={view.id} id={view.id} messageId={view.messageId} state={state} act={act} menu={openMenu} />}
          {view.kind === 'experiences' && <ExperiencePage state={state} act={act} menu={openMenu} />}
          {member && <MemberPage key={member.id} agent={member} state={state} act={act} menu={openMenu} />}
          {view.kind === 'member' && !member && <p className="p-10 text-center text-sm text-muted-foreground">找不到这位成员。<a className="text-primary underline" href="#">回到首页</a></p>}
        </main>
      </div>
      <ConsentDialog />
      <Toaster position="top-center" theme="system" offset={16} />
    </div>
  )
}

function Sidebar({ state, view }: { state: State; view: View }) {
  const open = state.threads.filter((thread) => thread.archivedAt === null)
  const archived = state.threads.filter((thread) => thread.archivedAt !== null)
  const link = (href: string, current: boolean, children: ReactNode) => (
    <a key={href} href={href} aria-current={current ? 'page' : undefined}
      className={cn('flex min-h-9 items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm hover:bg-foreground/5', current && 'bg-foreground/8 font-medium')}>
      {children}
    </a>
  )
  const threadLink = (thread: State['threads'][number]) => link(`#thread/${thread.id}`, view.id === thread.id, (
    <>
      <span className="min-w-0 flex-1 truncate">{thread.title}</span>
      {thread.working === 1 && <span role="img" aria-label="正在回答" className="size-2 shrink-0 animate-pulse rounded-full bg-primary" />}
    </>
  ))
  const heading = 'px-2.5 pb-1 pt-5 text-xs font-medium text-muted-foreground'
  return (
    <nav className="flex h-full flex-col gap-0.5 overflow-y-auto p-3">
      <a href="#" className="mb-3 flex items-center gap-2 px-2 py-1 text-[15px] font-semibold"><img src="/icon.svg" alt="" className="size-6" />Fellowry</a>
      <Button asChild className="justify-start"><a href="#"><Plus />新讨论</a></Button>
      <h2 className={heading}>讨论</h2>
      {open.length === 0 && <p className="px-2.5 text-xs leading-5 text-muted-foreground">还没有讨论。</p>}
      {open.map(threadLink)}
      {archived.length > 0 && (
        <details><summary className="px-2.5 py-1.5 text-xs text-muted-foreground">已归档 {archived.length} 个</summary>{archived.map(threadLink)}</details>
      )}
      <h2 className={heading}>成员</h2>
      {state.agents.length === 0 && <p className="px-2.5 text-xs leading-5 text-muted-foreground">开始讨论后，成员会留在这里。</p>}
      {state.agents.map((agent) => {
        const learned = state.experiences.filter((item) => item.ownerId === agent.id && item.enabled === 1 && item.replacedBy === null).length
        return link(`#member/${agent.id}`, view.id === agent.id, (
          <>
            <Avatar id={agent.id} name={agent.name} size="sm" />
            <span className="min-w-0 flex-1 truncate">{agent.name}</span>
            {learned > 0 && <span className="inline-flex items-center gap-0.5 text-xs font-normal text-growth-foreground" title={`${learned} 条个人经验`}><Leaf className="size-3" />{learned}</span>}
          </>
        ))
      })}
      <h2 className={heading}>积累</h2>
      {link('#experiences', view.kind === 'experiences', <><LibraryBig className="size-4 text-muted-foreground" /><span className="flex-1">经验库</span><span className="text-xs text-muted-foreground">{state.experiences.length}</span></>)}
    </nav>
  )
}
