import { ArrowDown, Check, Copy, GitBranch, GitBranchPlus, MessageCircleQuestion, MoreHorizontal, PencilLine, RotateCcw, Trash2, UserPlus } from 'lucide-react'
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { submit } from './actions.tsx'
import { api, ApiError, type Act, type Fork, type Post, type RoomDetail, type State } from './api.ts'
import { PageHeader } from './components/PageHeader.tsx'
import { Avatar, Badge, Button, cn, Menu, MenuItem } from './components/ui.tsx'
import { Composer } from './Composer.tsx'
import { useServer, useText } from './live.ts'
import { DeleteRoom, Invite, NameRoom, RoomInfo } from './panels.tsx'
import { Reply } from './Reply.tsx'
import { useReveal } from './reveal.ts'
import { Dots, Offers, Raised, Thoughts } from './Thoughts.tsx'

const REASONS: Record<string, string> = {
  user_stopped: '你停下了这一轮。',
  nothing_to_say: 'TA 看过后觉得没有要说的。',
  server_restarted: '服务重启，说到一半中断了。',
  timeout: '等模型等太久了。',
  provider_error: '模型服务返回错误。',
  provider_auth: '模型服务不接受当前密钥，需检查服务器上的配置。',
  provider_balance: '模型服务账户余额不足，充值后可重来。',
  provider_busy: '模型服务繁忙，请稍后再试。',
  provider_unreachable: '与模型服务的连接失败或中断。',
  content_filtered: '模型服务的内容审核拦下了这次回答。',
  empty_reply: '模型返回了空内容。',
  memory_changed: '说话期间 TA 的记忆有删改，这次的话没有发出来，可以重来。',
}

type Round = RoomDetail['rounds'][number]

export function RoomPage({ id, state, act, menu }: { id: string; state: State; act: Act; menu: ReactNode }) {
  const [missing, setMissing] = useState(false)
  const read = useCallback(() => api<RoomDetail>('GET', `/rooms/${id}`), [id])
  const onError = useCallback((cause: unknown) => { if (cause instanceof ApiError && cause.status === 404) setMissing(true) }, [])
  const [detail] = useServer(read, onError)
  const [panel, setPanel] = useState<'' | 'info' | 'invite' | 'rename' | 'delete'>('')
  const [branching, setBranching] = useState<Post | null>(null)
  const scroll = useStickToEnd(detail !== null)

  if (missing) return <p className="p-10 text-center text-sm text-muted-foreground">找不到这个讨论。<a className="text-primary underline" href="#">回到首页</a></p>
  if (!detail) return <div className="flex h-full flex-col"><PageHeader menu={menu} title="" /></div>

  const last = detail.rounds.at(-1)
  const close = () => setPanel('')
  const titleOf = (roomId: string | null) => state.rooms.find((item) => item.id === roomId)?.title
  /** 用户说完到下一次说话之前算一轮。重来或让 TA 说会在同一处接着开新的一轮。 */
  const roundsAt = (seq: number) => detail.rounds.filter((item) => item.afterSeq === seq)

  return (
    <div className="flex h-full flex-col">
      <PageHeader menu={menu} title={detail.title}>
        <Button variant="ghost" size="sm" className="px-1.5" aria-label={`成员和公告，${detail.members.length} 位成员`} onClick={() => setPanel('info')}>
          <span className="flex -space-x-1">{detail.members.slice(0, 4).map((agent) => <Avatar key={agent.id} id={agent.id} name={agent.name} size="sm" className="ring-2 ring-background" />)}</span>
          {detail.members.length > 4 && `+${detail.members.length - 4}`}
        </Button>
        <Button variant="ghost" size="icon-sm" aria-label="邀请成员" onClick={() => setPanel('invite')}><UserPlus /></Button>
        <Menu trigger={<Button variant="ghost" size="icon-sm" aria-label="更多"><MoreHorizontal /></Button>}>
          <MenuItem onSelect={() => setPanel('rename')}><PencilLine />改标题</MenuItem>
          <MenuItem danger onSelect={() => setPanel('delete')}><Trash2 />删除讨论</MenuItem>
        </Menu>
      </PageHeader>

      <div className="relative min-h-0 flex-1">
        <div ref={scroll.view} className="h-full overflow-y-auto" onScroll={scroll.onScroll}>
          <section ref={scroll.content} aria-label="讨论内容" className="mx-auto max-w-3xl px-4 py-6">
            {detail.parentId && (
              <p className="mb-6 flex items-center gap-1.5 text-xs text-muted-foreground"><GitBranch className="size-3.5 shrink-0" />
                {titleOf(detail.parentId) ? <>分自<a className="text-primary underline-offset-2 hover:underline" href={`#room/${detail.parentId}`}>「{titleOf(detail.parentId)}」</a></> : '分自一个已删除的讨论'}，两边之后互不影响
              </p>
            )}
            {detail.posts.length === 0 && <p className="py-16 text-center text-sm text-muted-foreground">{detail.members.length === 0 ? '先邀请一位成员，再开始聊。' : '还没有人说话，在下面写第一句。'}</p>}
            {detail.posts.map((post) => (
              <Fragment key={post.id}>
                <Message post={post} detail={detail} state={state} titleOf={titleOf} onBranch={() => setBranching(post)} />
                {post.seq === detail.parentSeq && <p className="mt-6 flex items-center gap-3 text-xs text-muted-foreground before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border">从这里分开</p>}
                {detail.branches.filter((item) => item.parentSeq === post.seq).map((item) => (
                  <a key={item.id} href={`#room/${item.id}`} className="mt-3 flex w-fit items-center gap-1.5 rounded-lg px-2 py-1 text-xs text-primary hover:bg-muted"><GitBranch className="size-3.5" />从这里分出「{item.title}」</a>
                ))}
                {roundsAt(post.seq).map((round) => <Thoughts key={round.id} detail={detail} round={round} latest={round === last} act={act} />)}
                {roundsAt(post.seq).map((round) => round.wide === 1 && <Wide key={round.id} detail={detail} round={round} act={act} />)}
              </Fragment>
            ))}
            {last?.status === 'active' && last.wide === 0 && <Working detail={detail} round={last} />}
            {last && last.status !== 'active' && REASONS[last.reason] && (
              <p role="status" className="mt-5 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                {REASONS[last.reason]}
                {detail.members.length > 0 && last.reason !== 'nothing_to_say' && <Button size="sm" onClick={() => act(() => submit(`/rooms/${id}/retry`))}><RotateCcw />重来</Button>}
              </p>
            )}
            {last?.status === 'failed' && !REASONS[last.reason] && <p role="status" className="mt-5 flex items-center gap-2 text-sm text-muted-foreground">这一轮没有完成。<Button size="sm" onClick={() => act(() => submit(`/rooms/${id}/retry`))}><RotateCcw />重来</Button></p>}
          </section>
        </div>
        {scroll.behind && (
          <Button size="sm" className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full shadow-md" onClick={scroll.toEnd}><ArrowDown />看最新的</Button>
        )}
      </div>

      {detail.members.length === 0 ? <p className="border-t p-4 text-center"><Button variant="primary" onClick={() => setPanel('invite')}><UserPlus />邀请成员</Button></p>
        : <>{detail.demo === 1 && <DemoHints detail={detail} act={act} onSent={scroll.toEnd} />}<Composer key={id} detail={detail} act={act} onSent={scroll.toEnd} /></>}

      {panel === 'info' && <RoomInfo detail={detail} act={act} onClose={close} onInvite={() => setPanel('invite')} />}
      {panel === 'invite' && <Invite detail={detail} state={state} act={act} onClose={close} />}
      {panel === 'rename' && <NameRoom title="改标题" value={detail.title} onClose={close} onSave={(title) => act(() => api('PATCH', `/rooms/${id}`, { title }))} />}
      {panel === 'delete' && <DeleteRoom detail={detail} act={act} onClose={close} />}
      {branching && (
        <NameRoom title="从这里另开一个讨论" description="这条和之前的内容会带过去，成员读过的不用重读。两边之后互不影响。" value={`${detail.title.slice(0, 80)} · 另一种走法`} action="分出去" onClose={() => setBranching(null)}
          onSave={(title) => act(async () => { location.hash = `room/${(await api<{ id: string }>('POST', `/rooms/${id}/branch`, { seq: branching.seq, title })).id}` })} />
      )}
    </div>
  )
}

function Message({ post, detail, state, titleOf, onBranch }: { post: Post; detail: RoomDetail; state: State; titleOf: (id: string | null) => string | undefined; onBranch: () => void }) {
  if (post.kind === 'host') {
    return (
      <div className="message host mt-6 flex items-start gap-3 rounded-xl border bg-panel px-4 py-3 text-sm leading-6">
        <MessageCircleQuestion className="mt-1 size-4 shrink-0 text-muted-foreground" /><p className="whitespace-pre-wrap">{post.text}</p>
      </div>
    )
  }
  if (post.author === null) {
    return (
      <div className="message mine mt-8 flex justify-end first:mt-0">
        <p className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-muted px-4 py-2.5 text-[15px] leading-7 [overflow-wrap:anywhere]">{post.text}</p>
      </div>
    )
  }
  const fork = detail.forks.find((item) => item.id === post.forkId)
  const round = fork && detail.rounds.find((item) => item.id === fork.roundId)
  const hand = fork && detail.forks.find((item) => item.roundId === fork.roundId && item.kind === 'judge' && item.agentId === fork.agentId && item.status === 'raised')
  const gone = !state.agents.some((agent) => agent.id === post.agentId)
  return (
    <div className="message mt-6">
      <Speaker id={post.agentId ?? post.author} name={post.author} gone={gone} note={round?.nudge ? '你请 TA 把刚才没说的说出来' : fork?.angle ? `你挑了「${fork.angle}」` : ''} />
      {hand && <Raised hand={hand} title={titleOf(hand.sourceRoomId)} />}
      <div className="mt-1.5 md:pl-12">
        <Spoken runId={post.forkId} text={post.text} />
        <div className="-ml-2 mt-1.5 flex items-center gap-1">
          {post.kind === 'partial' && <Badge className="ml-2">说到这里停下了</Badge>}
          <CopyButton text={post.text} />
          <Button variant="ghost" size="icon-sm" aria-label="从这里另开一个讨论" title="从这里另开一个讨论" onClick={onBranch}><GitBranchPlus /></Button>
        </div>
      </div>
    </div>
  )
}

/** 刚写完的回答接着显示完，其余的直接全部显示。 */
function Spoken({ runId, text }: { runId: string | null; text: string }) {
  return <Reply text={useReveal(runId, text, true)} />
}

function Speaker({ id, name, note, gone, status }: { id: string; name: string; note?: string; gone?: boolean; status?: string }) {
  return (
    <div className="flex items-center gap-3">
      <Avatar id={id} name={name} />
      <div className="min-w-0 text-sm">
        {gone ? <strong className="font-semibold">{name}</strong> : <a href={`#member/${id}`} className="font-semibold hover:underline">{name}</a>}
        {status && <span className="ml-2 text-xs text-muted-foreground">{status}</span>}
        {note && <span className="block text-xs leading-5 text-muted-foreground">{note}</span>}
      </div>
    </div>
  )
}

/** 正在进行的一步：选人，或某位成员正在说。 */
function Working({ detail, round }: { detail: RoomDetail; round: Round }) {
  const fork = detail.forks.findLast((item) => item.roundId === round.id && item.kind === 'speak' && item.status === 'running')
  const agent = detail.members.find((item) => item.id === fork?.agentId)
  if (!fork || !agent) return <p role="status" className="mt-6 flex items-center gap-2 text-sm text-muted-foreground"><Dots />在看谁来接话</p>
  return <Speaking key={fork.id} fork={fork} name={agent.name} />
}
function Speaking({ fork, name }: { fork: Fork; name: string }) {
  const text = useReveal(fork.id, useText(fork.id), false)
  return (
    <div className="mt-6">
      <div role="status"><Speaker id={fork.agentId} name={name} status={text === '' ? '正在想' : '正在说'} /></div>
      <div className="mt-1.5 md:pl-12">{text === '' ? <Dots /> : <Reply text={text} streaming />}</div>
    </div>
  )
}

function Wide({ detail, round, act }: { detail: RoomDetail; round: Round; act: Act }) {
  const forks = detail.forks.filter((item) => item.roundId === round.id && item.angle !== '')
  return forks.length === 0 ? null : <Offers forks={forks} agent={detail.members.find((item) => item.id === round.targetId)} act={act} />
}

const HINTS = [
  { text: '那就定了：周五上午给所有用户推送升级。', tip: '先点这句' },
  { text: '改一下：先只给新买设备的用户推送，老用户等修好再说。', tip: '接着点：已经避开了' },
  { text: '通知标题用「3.0 来了」可以吗？', tip: '再点：问一件无关的事' },
]
/** 示例讨论里可以依次点的话。 */
function DemoHints({ detail, act, onSent }: { detail: RoomDetail; act: Act; onSent: () => void }) {
  // 一次给一句，后面的话要接着前面才说得通。
  const left = HINTS.filter((hint) => !detail.posts.some((post) => post.text === hint.text)).slice(0, 1)
  if (detail.members.length < 2 || left.length === 0 || detail.rounds.at(-1)?.status === 'active') return null
  return (
    <div className="mx-auto w-full max-w-3xl px-3 pb-2 md:px-4">
      <p className="text-xs leading-5 text-muted-foreground">这是编的示例。阿拓在另一个讨论里知道一件事，这里没人提过。点下面的话试试，看每个人心里在想什么。</p>
      <div className="mt-1.5 flex gap-2 overflow-x-auto pb-1 md:flex-wrap">
        {left.map((hint) => (
          <Button key={hint.text} size="sm" className="h-auto w-60 whitespace-normal py-1.5 text-left font-normal md:w-auto" onClick={() => { onSent(); void act(() => submit(`/rooms/${detail.id}/say`, { text: hint.text })) }}>
            <span>{hint.text}<small className="block text-xs text-muted-foreground">{hint.tip}</small></span>
          </Button>
        ))}
      </div>
    </div>
  )
}

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false)
  const copy = async () => {
    await navigator.clipboard.writeText(text).catch(() => {})
    setDone(true)
    setTimeout(() => setDone(false), 1500)
  }
  return <Button variant="ghost" size="icon-sm" aria-label="复制" onClick={copy}>{done ? <Check /> : <Copy />}</Button>
}

/** 打开时看到最新一条。正在看末尾时，新内容会带着页面往下走；翻看旧内容时不打扰，只给一个按钮。 */
function useStickToEnd(loaded: boolean) {
  const view = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLElement>(null)
  const stuck = useRef(true)
  const last = useRef(0)
  const [behind, setBehind] = useState(false)
  const toEnd = useCallback(() => {
    stuck.current = true
    setBehind(false)
    if (view.current) view.current.scrollTop = view.current.scrollHeight
  }, [])
  const onScroll = useCallback(() => {
    const element = view.current!
    const gap = element.scrollHeight - element.scrollTop - element.clientHeight
    // 内容变高也会触发滚动事件，只有用户往上翻才算离开末尾。
    if (gap < 40) stuck.current = true
    else if (element.scrollTop < last.current - 2) stuck.current = false
    last.current = element.scrollTop
    setBehind(!stuck.current && gap > 200)
  }, [])
  useLayoutEffect(() => {
    if (!loaded || !view.current || !content.current) return
    toEnd()
    const observer = new ResizeObserver(() => { if (stuck.current) toEnd() })
    observer.observe(content.current)
    observer.observe(view.current)
    return () => observer.disconnect()
  }, [loaded, toEnd])
  useEffect(() => { last.current = view.current?.scrollTop ?? 0 }, [loaded])
  return { view, content, onScroll, behind, toEnd }
}
