import { GitBranch, Menu as MenuIcon, Plus, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Toaster, toast } from 'sonner'
import { ConsentDialog } from './actions.tsx'
import { api, ApiError, LoginExpired, type Act, type RoomItem, type State } from './api.ts'
import { Avatar, Button, cn, Drawer } from './components/ui.tsx'
import { HomePage } from './HomePage.tsx'
import { connect, useServer } from './live.ts'
import { MemberPage } from './MemberPage.tsx'
import { Confirm } from './panels.tsx'
import { RoomPage } from './RoomPage.tsx'

type View = { kind: 'home' | 'room' | 'member'; id: string }

/** 刷新后回到原来的页面。#new/成员 表示和这位成员新开一个讨论。 */
function viewFromHash(): View {
  const match = /^#(room|member|new)\/([\w-]+)$/.exec(location.hash)
  if (!match) return { kind: 'home', id: '' }
  return { kind: match[1] === 'new' ? 'home' : match[1] as 'room' | 'member', id: match[2]! }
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
  const title = view.kind === 'room' ? state?.rooms.find((room) => room.id === view.id)?.title : member?.name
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
      {notice && <p role="alert" className="pointer-events-auto relative z-60 shrink-0 bg-danger px-4 py-2 text-center text-sm text-background">{notice}</p>}
      <div className="flex min-h-0 flex-1">
        <aside className="hidden w-68 shrink-0 border-r bg-panel md:block"><Sidebar state={state} view={view} act={act} /></aside>
        <Drawer side="left" open={browsing} onClose={() => setBrowsing(false)} title="菜单"><Sidebar state={state} view={view} act={act} /></Drawer>
        <main className="min-w-0 flex-1">
          {view.kind === 'home' && <HomePage key={view.id} state={state} act={act} memberId={view.id} menu={openMenu} />}
          {view.kind === 'room' && <RoomPage key={view.id} id={view.id} state={state} act={act} menu={openMenu} />}
          {member && <MemberPage key={member.id} agent={member} state={state} act={act} menu={openMenu} />}
          {view.kind === 'member' && !member && <p className="p-10 text-center text-sm text-muted-foreground">找不到这位成员。<a className="text-primary underline" href="#">回到首页</a></p>}
        </main>
      </div>
      <ConsentDialog />
      <Toaster position="top-center" theme="system" offset={16} />
    </div>
  )
}

/** 讨论按分出的关系缩进排列，最近有动静的一组在前。 */
function arrange(rooms: readonly RoomItem[]): { room: RoomItem; depth: number }[] {
  const known = new Set(rooms.map((room) => room.id))
  const under = (parent: string | null, depth: number): { room: RoomItem; depth: number }[] =>
    rooms.filter((room) => (room.parentId && known.has(room.parentId) ? room.parentId : null) === parent).flatMap((room) => [{ room, depth }, ...under(room.id, depth + 1)])
  return under(null, 0)
}

function Sidebar({ state, view, act }: { state: State; view: View; act: Act }) {
  const [clearing, setClearing] = useState(false)
  const link = (href: string, current: boolean, depth: number, children: ReactNode) => (
    <a key={href} href={href} aria-current={current ? 'page' : undefined} style={{ paddingLeft: 10 + Math.min(depth, 4) * 14 }}
      className={cn('flex min-h-9 items-center gap-2.5 rounded-lg py-1.5 pr-2.5 text-sm hover:bg-foreground/5', current && 'bg-foreground/8 font-medium')}>
      {children}
    </a>
  )
  const rooms = (demo: number) => arrange(state.rooms.filter((room) => room.demo === demo)).map(({ room, depth }) => link(`#room/${room.id}`, view.id === room.id, depth, (
    <>
      {depth > 0 && <GitBranch aria-label="分出的讨论" className="-mr-1 size-3.5 shrink-0 text-muted-foreground" />}
      <span className="min-w-0 flex-1 truncate">{room.title}</span>
      {room.working === 1 && <span role="img" aria-label="正在进行" className="size-2 shrink-0 animate-pulse rounded-full bg-primary" />}
    </>
  )))
  const members = (demo: number) => state.agents.filter((agent) => agent.demo === demo).map((agent) => link(`#member/${agent.id}`, view.id === agent.id, 0,
    <><Avatar id={agent.id} name={agent.name} size="sm" /><span className="min-w-0 flex-1 truncate">{agent.name}</span></>))
  const heading = 'px-2.5 pb-1 pt-5 text-xs font-medium text-muted-foreground'
  const own = { rooms: rooms(0), members: members(0) }
  const demo = [...rooms(1), ...members(1)]
  return (
    <nav className="flex h-full flex-col gap-0.5 overflow-y-auto p-3">
      <a href="#" className="mb-3 flex items-center gap-2 px-2 py-1 text-[15px] font-semibold"><img src="/icon.svg" alt="" className="size-6" />Fellowry</a>
      <Button asChild className="justify-start"><a href="#"><Plus />新讨论</a></Button>
      <h2 className={heading}>讨论</h2>
      {own.rooms.length > 0 ? own.rooms : <p className="px-2.5 text-xs leading-5 text-muted-foreground">还没有讨论。</p>}
      <h2 className={heading}>成员</h2>
      {own.members.length > 0 ? own.members : <p className="px-2.5 text-xs leading-5 text-muted-foreground">开始讨论后，成员会留在这里。</p>}
      {demo.length > 0 && (
        <>
          <h2 className={cn(heading, 'flex items-center justify-between')}>示例，内容是编的<Button variant="ghost" size="icon-sm" className="-my-2 -mr-1.5" aria-label="删除示例" onClick={() => setClearing(true)}><Trash2 className="size-3.5!" /></Button></h2>
          {demo}
        </>
      )}
      {clearing && <Confirm title="删除示例？" description="示例里的讨论和成员会一起删除，你自己的不受影响。以后可以在首页重新打开。" action="删除" onClose={() => setClearing(false)}
        onConfirm={() => act(async () => { await api('DELETE', '/demo'); location.hash = '' })} />}
    </nav>
  )
}
