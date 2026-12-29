import { Archive, ArchiveRestore, ArrowDown, Check, Copy, CornerDownRight, Leaf, MessageCircleQuestion, MoreHorizontal, PencilLine, RotateCcw, Sprout, Trash2, UserPlus } from 'lucide-react'
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { ask, withConsent } from './actions.tsx'
import { api, ApiError, type Act, type Provided, type State, type ThreadDetail } from './api.ts'
import { Composer } from './Composer.tsx'
import { PageHeader } from './components/PageHeader.tsx'
import { Avatar, Badge, Button, cn, Field, inputStyle, Menu, MenuItem, Modal, Popover } from './components/ui.tsx'
import { useReveal } from './reveal.ts'
import { DeleteThread, ExperienceCard, ExperienceEditor } from './experiences.tsx'
import { useServer, useText } from './live.ts'
import { Invite, ThreadInfo } from './members.tsx'
import { Reply } from './Reply.tsx'

const REASONS: Record<string, string> = {
  user_stopped: '你停下了这次回答。',
  background_changed: '背景改了，这次回答作废。',
  members_changed: '成员有变动，这次回答作废。',
  agent_changed: '这位成员的设定改了，这次回答作废。',
  experience_changed: '带入的经验改了，这次回答作废。',
  thread_archived: '讨论归档过，这次回答作废。',
  outdated: '讨论内容有变动，这次回答作废。',
  server_restarted: '服务重启，回答中断了。',
  timeout: '等模型等太久了。',
  provider_error: '模型服务返回错误。',
  provider_auth: '模型服务不接受当前密钥，需检查服务器上的配置。',
  provider_balance: '模型服务账户余额不足，充值后可重新发送。',
  provider_busy: '模型服务繁忙，请稍后再试。',
  provider_unreachable: '与模型服务的连接失败或中断。',
  content_filtered: '模型服务的内容审核拦下了这次回答。',
  empty_reply: '模型返回了空内容。',
}

export function ThreadPage({ id, messageId, state, act, menu }: {
  id: string; /** 从经验回到来源时要定位的消息。 */ messageId?: string; state: State; act: Act; menu: ReactNode
}) {
  const [missing, setMissing] = useState(false)
  const read = useCallback(() => api<ThreadDetail>('GET', `/threads/${id}`), [id])
  const onError = useCallback((cause: unknown) => { if (cause instanceof ApiError && cause.status === 404) setMissing(true) }, [])
  const [detail] = useServer(read, onError)
  const [panel, setPanel] = useState<'' | 'info' | 'invite' | 'rename' | 'delete'>('')
  const scroll = useStickToEnd(detail !== null, messageId)

  if (missing) return <p className="p-10 text-center text-sm text-muted-foreground">找不到这个讨论。<a className="text-primary underline" href="#">回到首页</a></p>
  if (!detail) return <div className="flex h-full flex-col"><PageHeader menu={menu} title="" /></div>

  const archived = detail.archivedAt !== null
  const turn = detail.latestTurn
  const active = turn?.status === 'active'
  const close = () => setPanel('')
  const archive = () => act(() => api('POST', `/threads/${id}/archive`, { archived: !archived }))
  const canReflect = detail.hasNews && !active && !archived && detail.messages.some((message) => message.agentId !== null)
  const reflecting = detail.reflections.at(-1)?.status === 'running'
  const reflect = () => act(() => withConsent(() => api('POST', `/threads/${id}/reflect`)))

  return (
    <div className="flex h-full flex-col">
      <PageHeader menu={menu} title={detail.title}>
        <Button variant="ghost" size="sm" className="px-1.5" aria-label={`成员和背景，${detail.members.length} 位成员`} onClick={() => setPanel('info')}>
          <span className="flex -space-x-1">{detail.members.slice(0, 4).map((agent) => <Avatar key={agent.id} id={agent.id} name={agent.name} size="sm" className="ring-2 ring-background" />)}</span>
          {detail.members.length > 4 && `+${detail.members.length - 4}`}
        </Button>
        {!archived && <Button variant="ghost" size="icon-sm" aria-label="邀请成员" onClick={() => setPanel('invite')}><UserPlus /></Button>}
        <Menu trigger={<Button variant="ghost" size="icon-sm" aria-label="更多"><MoreHorizontal /></Button>}>
          <MenuItem disabled={!canReflect || reflecting} onSelect={reflect}><Sprout />现在总结经验</MenuItem>
          {!archived && <MenuItem onSelect={() => setPanel('rename')}><PencilLine />改标题</MenuItem>}
          <MenuItem onSelect={archive}>{archived ? <><ArchiveRestore />恢复讨论</> : <><Archive />归档</>}</MenuItem>
          <MenuItem danger onSelect={() => setPanel('delete')}><Trash2 />删除讨论</MenuItem>
        </Menu>
      </PageHeader>

      <div className="relative min-h-0 flex-1">
        <div ref={scroll.view} className="h-full overflow-y-auto" onScroll={scroll.onScroll}>
          <section ref={scroll.content} aria-label="消息" className="mx-auto max-w-3xl px-4 py-6">
            {detail.messages.length === 0 && <p className="py-16 text-center text-sm text-muted-foreground">{detail.members.length === 0 ? '先邀请一位成员，再开始提问。' : '还没有消息，在下面写第一句。'}</p>}
            {detail.messages.map((message) => (
              <Fragment key={message.id}>
                <Message message={message} state={state} found={message.id === messageId} />
                <Growth detail={detail} state={state} act={act} seq={message.seq} />
              </Fragment>
            ))}
            {active && <Working key={turn.runId} detail={detail} />}
            {turn && !active && turn.status !== 'done' && (
              <p role="status" className="mt-5 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                {REASONS[turn.reason ?? ''] ?? '这次回答没有完成。'}
                {!archived && detail.members.length > 0 && (
                  <Button size="sm" onClick={() => act(() => ask(id, {
                    retryOf: turn.id, excluded: [],
                    // 点名的成员还在就仍由 TA 回答，否则交给现在的成员。
                    ...(turn.mode === 'answer' && detail.members.some((agent) => agent.id === turn.agentId) ? { targetId: turn.agentId } : {}),
                  }))}><RotateCcw />重新回答</Button>
                )}
              </p>
            )}
            {reflecting && <p role="status" className="mt-6 flex items-center gap-2 text-sm text-growth-foreground"><Sprout className="size-4 animate-pulse" />正在回顾这段讨论，看有什么值得记住</p>}
            {canReflect && !reflecting && (
              <p className="mt-6 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                {detail.reflectAt !== null && detail.reflections.at(-1)?.status !== 'failed' && '讨论停下来后，会自动总结经验。'}
                <button className="text-primary underline-offset-4 hover:underline" onClick={reflect}>现在总结</button>
              </p>
            )}
          </section>
        </div>
        {scroll.behind && (
          <Button size="sm" className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full shadow-md" onClick={scroll.toEnd}><ArrowDown />看最新的</Button>
        )}
      </div>

      {archived ? <p className="flex items-center justify-center gap-3 border-t p-4 text-sm text-muted-foreground">已归档，恢复后才能继续聊。<Button size="sm" onClick={archive}>恢复讨论</Button></p>
        : detail.members.length === 0 ? <p className="border-t p-4 text-center"><Button variant="primary" onClick={() => setPanel('invite')}><UserPlus />邀请成员</Button></p>
          : <Composer key={id} detail={detail} state={state} act={act} onSent={scroll.toEnd} />}

      {panel === 'info' && <ThreadInfo detail={detail} state={state} act={act} onClose={close} onInvite={() => setPanel('invite')} />}
      {panel === 'invite' && <Invite detail={detail} state={state} act={act} onClose={close} />}
      {panel === 'rename' && <Rename detail={detail} act={act} onClose={close} />}
      {panel === 'delete' && <DeleteThread threadId={id} state={state} act={act} onClose={close} />}
    </div>
  )
}

type Item = ThreadDetail['messages'][number]

function Message({ message, state, found }: { message: Item; state: State; found: boolean }) {
  const mark = found && 'rounded-xl ring-2 ring-ring ring-offset-4 ring-offset-background'
  if (message.kind === 'host') {
    return (
      <div id={message.id} className={cn('message host mt-6 flex items-start gap-3 rounded-xl border bg-panel px-4 py-3 text-sm leading-6', mark)}>
        <MessageCircleQuestion className="mt-1 size-4 shrink-0 text-muted-foreground" /><p className="whitespace-pre-wrap">{message.text}</p>
      </div>
    )
  }
  if (message.agentId === null) {
    return (
      <div id={message.id} className="message mine mt-8 flex justify-end first:mt-0">
        <p className={cn('max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-muted px-4 py-2.5 text-[15px] leading-7 [overflow-wrap:anywhere]', mark)}>{message.text}</p>
      </div>
    )
  }
  const gone = !state.agents.some((agent) => agent.id === message.agentId)
  return (
    <div id={message.id} className={cn('message mt-6', mark)}>
      <Speaker id={message.agentId} name={message.author ?? ''} note={message.note} gone={gone} />
      <div className="mt-1.5 md:pl-12">
        <Spoken runId={message.runId} text={message.text} />
        <div className="-ml-2 mt-1.5 flex items-center gap-1">
          {message.kind === 'partial' && <Badge className="ml-2">说到这里停下了</Badge>}
          {message.provided && message.provided.length > 0 && <Carried items={message.provided} />}
          <CopyButton text={message.text} />
        </div>
      </div>
    </div>
  )
}

/** 刚写完的回答接着显示完，其余的直接全部显示。 */
function Spoken({ runId, text }: { runId: string | null; text: string }) {
  return <Reply text={useReveal(runId, text, true)} />
}

function Speaker({ id, name, note, gone, status }: { id: string; name: string; note?: string | null; gone?: boolean; status?: string }) {
  return (
    <div className="flex items-center gap-3">
      <Avatar id={id} name={name} />
      <div className="min-w-0 text-sm">
        {gone ? <strong className="font-semibold">{name}</strong> : <a href={`#member/${id}`} className="font-semibold hover:underline">{name}</a>}
        {status && <span className="ml-2 text-xs text-muted-foreground">{status}</span>}
        {note && <span className="flex items-start gap-1 text-xs leading-5 text-muted-foreground"><CornerDownRight className="mt-1 size-3 shrink-0" />{note}</span>}
      </div>
    </div>
  )
}

/** 正在进行的一步：选人，或某位成员正在说。 */
function Working({ detail }: { detail: ThreadDetail }) {
  const turn = detail.latestTurn!
  const text = useReveal(turn.runId, useText(turn.runId), false)
  if (turn.step === 'decide') {
    return <p role="status" className="mt-6 flex items-center gap-2 text-sm text-muted-foreground"><Dots />正在看谁来接话</p>
  }
  const name = detail.members.find((agent) => agent.id === turn.agentId)?.name ?? ''
  return (
    <div className="mt-6">
      <div role="status"><Speaker id={turn.agentId} name={name} note={turn.note} status={text === '' ? '正在想' : '正在说'} /></div>
      <div className="mt-1.5 md:pl-12">{text === '' ? <Dots /> : <Reply text={text} streaming />}</div>
    </div>
  )
}

const Dots = () => (
  <span aria-hidden="true" className="inline-flex gap-1 py-2">{[0, 150, 300].map((delay) => <span key={delay} style={{ animationDelay: `${delay}ms` }} className="size-1.5 animate-bounce rounded-full bg-muted-foreground/60" />)}</span>
)

/** 回答实际得到了哪些经验。只说明提供过，不代表模型采用了。 */
function Carried({ items }: { items: Provided[] }) {
  return (
    <Popover trigger={<Button variant="ghost" size="sm" className="text-growth-foreground"><Leaf />带着 {items.length} 条经验</Button>}>
      <p className="text-sm font-medium">这次回答带着的经验</p>
      <ul className="mt-2 grid gap-2 text-sm leading-6">
        {items.map((item) => (
          <li key={item.id} className="whitespace-pre-wrap rounded-lg bg-muted px-3 py-2">
            {item.state === 'same' ? item.text : <span className="text-muted-foreground">{item.state === 'changed' ? '这条经验之后改过，不再显示当时的内容' : '这条经验已删除'}</span>}
            <small className="block text-xs text-muted-foreground">{item.shared ? '全体成员' : '个人经验'}</small>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-xs leading-5 text-muted-foreground">这里列出提供给成员的内容，不代表每一条都用上了。</p>
    </Popover>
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

/** 某次总结的结果，显示在它回顾到的最后一条消息后面。 */
function Growth({ detail, state, act, seq }: { detail: ThreadDetail; state: State; act: Act; seq: number }) {
  const [adding, setAdding] = useState(false)
  return detail.reflections.filter((item) => item.uptoSeq === seq).map((reflection) => {
    const items = state.experiences.filter((item) => item.reflectionId === reflection.id)
    if (items.length > 0) {
      return (
        <section key={reflection.id} aria-label="学到的经验" className="mt-6 overflow-hidden rounded-xl border border-growth-border bg-growth animate-in fade-in-0 slide-in-from-bottom-2 duration-500">
          <h2 className="flex items-center gap-2 px-4 pt-3 text-sm font-medium text-growth-foreground"><Sprout className="size-4" />从这段讨论里学到 {items.length} 条，下次会自动带上</h2>
          <ul className="divide-y divide-growth-border">{items.map((item) => <ExperienceCard key={item.id} item={item} state={state} act={act} compact />)}</ul>
        </section>
      )
    }
    const text = reflection.status === 'failed' ? (detail.reflectAt !== null ? '总结经验没有成功，稍后会自动再试。' : '总结经验没有成功。')
      : reflection.status === 'done' && reflection.learned === 0 ? '回顾过这段讨论，没有总结出新经验。' : ''
    // 没有新经验和失败的提示只保留最近一次，免得每轮都留一行。
    if (!text || reflection !== detail.reflections.at(-1)) return null
    return (
      <p key={reflection.id} role="status" className="mt-6 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
        {text}
        {reflection.status === 'done' && <button className="text-primary underline-offset-4 hover:underline" onClick={() => setAdding(true)}>自己写一条</button>}
        {adding && <ExperienceEditor state={state} act={act} onClose={() => setAdding(false)} />}
      </p>
    )
  })
}

function Rename({ detail, act, onClose }: { detail: ThreadDetail; act: Act; onClose: () => void }) {
  const [title, setTitle] = useState(detail.title)
  const save = async (event: FormEvent) => {
    event.preventDefault()
    if (await act(() => api('PATCH', `/threads/${detail.id}`, { title }))) onClose()
  }
  return (
    <Modal open onClose={onClose} title="改标题">
      <form className="grid gap-4" onSubmit={save}>
        <Field label="标题"><input autoFocus required maxLength={100} className={inputStyle} value={title} onChange={(event) => setTitle(event.target.value)} /></Field>
        <div className="flex justify-end gap-2"><Button onClick={onClose}>取消</Button><Button type="submit" variant="primary" disabled={title.trim() === ''}>保存</Button></div>
      </form>
    </Modal>
  )
}

/** 打开时看到最新一条。正在看末尾时，新内容会带着页面往下走；翻看旧内容时不打扰，只给一个按钮。 */
function useStickToEnd(loaded: boolean, messageId: string | undefined) {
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
    const source = messageId && document.getElementById(messageId)
    if (source) {
      stuck.current = false
      source.scrollIntoView({ block: 'center' })
    } else toEnd()
    const observer = new ResizeObserver(() => { if (stuck.current) toEnd() })
    observer.observe(content.current)
    observer.observe(view.current)
    return () => observer.disconnect()
  }, [loaded, messageId, toEnd])
  useEffect(() => { last.current = view.current?.scrollTop ?? 0 }, [loaded])
  return { view, content, onScroll, behind, toEnd }
}
