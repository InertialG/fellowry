import { Check, GitBranchPlus, Hand, MessageCircle } from 'lucide-react'
import { submit } from './actions.tsx'
import { api, type Act, type Agent, type Fork, type RoomDetail } from './api.ts'
import { Avatar, Button, cn } from './components/ui.tsx'
import { useText } from './live.ts'
import { Reply } from './Reply.tsx'

export const Dots = () => (
  <span aria-hidden="true" className="inline-flex gap-1 py-2">{[0, 150, 300].map((delay) => <span key={delay} style={{ animationDelay: `${delay}ms` }} className="size-1.5 animate-bounce rounded-full bg-muted-foreground/60" />)}</span>
)

/** 用户说完后，每位成员各分一支想过什么。最近一轮直接显示，更早的收起来。 */
export function Thoughts({ detail, round, latest, act }: { detail: RoomDetail; round: RoomDetail['rounds'][number]; latest: boolean; act: Act }) {
  const forks = detail.forks.filter((item) => item.roundId === round.id && item.kind === 'judge' && ['running', 'quiet', 'raised'].includes(item.status))
  const nameOf = (fork: Fork) => detail.members.find((item) => item.id === fork.agentId)
  const spoke = (fork: Fork) => detail.forks.some((item) => item.roundId === round.id && item.kind === 'speak' && item.agentId === fork.agentId && item.status !== 'failed' && item.status !== 'dropped')
  // 已经开口的，想法就在 TA 说的话里。
  const shown = forks.flatMap((fork) => { const agent = nameOf(fork); return agent && !spoke(fork) ? [{ fork, agent }] : [] })
  if (shown.length === 0) return null
  const list = <ul className="grid gap-1.5">{shown.map(({ fork, agent }) => <Thought key={fork.id} fork={fork} agent={agent} act={act} active={round.status === 'active'} />)}</ul>
  if (latest) return <section aria-label="没说出口的" className="mt-4">{list}</section>
  return (
    <details className="group mt-3">
      <summary className="w-fit rounded-lg px-2 py-1 text-xs text-muted-foreground hover:bg-muted">{shown.map((item) => item.agent.name).join('、')}想过，没说</summary>
      <div className="mt-1.5">{list}</div>
    </details>
  )
}

function Thought({ fork, agent, active, act }: { fork: Fork; agent: Agent; active: boolean; act: Act }) {
  const raised = fork.status === 'raised'
  const speak = () => act(() => submit(`/forks/${fork.id}/pick`))
  const elsewhere = () => act(async () => {
    const round = await submit<{ roomId: string }>(`/forks/${fork.id}/branch`)
    if (round) location.hash = `room/${round.roomId}`
  })
  return (
    <li className="thought relative pl-7 text-sm leading-6 animate-in fade-in-0 duration-500">
      {/* 从对话里分出来的一小段线。 */}
      <span aria-hidden="true" className="absolute left-2 top-0 h-4 w-4 rounded-bl-lg border-b border-l border-dashed border-muted-foreground/40" />
      <div className={cn('rounded-xl border border-dashed px-3 py-2 text-muted-foreground', raised && 'border-growth-border bg-growth')}>
        <p className="flex items-start gap-2">
          <Avatar id={agent.id} name={agent.name} size="sm" className="opacity-70" />
          {fork.status === 'running' ? <span className="flex items-center gap-2 text-xs leading-6">{agent.name}在想要不要开口<Dots /></span> : (
            <span className="min-w-0 flex-1">
              <span className="text-foreground/75">{fork.thought || '没有特别的想法'}</span>
              <span className="ml-2 whitespace-nowrap text-xs">{raised ? '想说，还没轮到' : fork.hold ? `没说：${fork.hold}` : '没说'}</span>
            </span>
          )}
        </p>
        {fork.status !== 'running' && !active && (
          <p className="-ml-1 mt-0.5 flex flex-wrap gap-x-1 pl-7">
            <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={speak}><MessageCircle className="size-3.5!" />让 TA 说</Button>
            <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={elsewhere}><GitBranchPlus className="size-3.5!" />回到这里另开</Button>
          </p>
        )}
      </div>
    </li>
  )
}

/** 没人请 TA，是 TA 自己要说的。写明依据来自哪个讨论。 */
export function Raised({ hand, title }: { hand: Fork; title: string | undefined }) {
  return (
    <p className="mt-1.5 flex w-fit items-start gap-1.5 rounded-lg bg-growth px-2.5 py-1 text-xs leading-5 text-growth-foreground md:ml-12">
      <Hand className="mt-0.5 size-3.5 shrink-0" />
      <span>没人点名，自己开口。{title && hand.sourceRoomId ? <>想起了<a className="underline underline-offset-2" href={`#room/${hand.sourceRoomId}`}>「{title}」</a>里的事</> : '想起了在别处知道的事'}{hand.fact && `：“${hand.fact}”`}</span>
    </p>
  )
}

/** 从同一处分出的几支，用户挑一支。 */
export function Offers({ forks, agent, act }: { forks: readonly Fork[]; agent: Agent | undefined; act: Act }) {
  const open = forks.some((item) => item.status === 'running' || item.status === 'offered')
  const cards = <ul className="grid gap-3 md:grid-cols-3">{forks.map((fork) => <Offer key={fork.id} fork={fork} act={act} />)}</ul>
  if (!open) {
    const rest = forks.filter((item) => item.draft !== '' && item.status !== 'merged')
    return rest.length === 0 ? null : (
      <details className="mt-3">
        <summary className="w-fit rounded-lg px-2 py-1 text-xs text-muted-foreground hover:bg-muted">另外 {rest.length} 种没选的想法</summary>
        <ul className="mt-1.5 grid gap-3 md:grid-cols-2">{rest.map((fork) => <Offer key={fork.id} fork={fork} act={act} />)}</ul>
      </details>
    )
  }
  return (
    <section aria-label="几种想法" className="mt-6">
      <p className="mb-2 flex items-center gap-2 text-sm">{agent && <Avatar id={agent.id} name={agent.name} size="sm" />}<strong className="font-medium">{agent?.name}</strong><span className="text-muted-foreground">从同一处想了几种，挑一种接着聊</span></p>
      {cards}
    </section>
  )
}

function Offer({ fork, act }: { fork: Fork; act: Act }) {
  const text = useText(fork.id)
  const running = fork.status === 'running'
  const body = running ? text : fork.draft
  return (
    <li className="offer flex min-w-0 flex-col rounded-xl border border-dashed p-3">
      <h3 className="text-xs font-medium text-growth-foreground">{fork.angle}</h3>
      <div className="mt-1.5 max-h-80 flex-1 overflow-y-auto text-sm">
        {body ? <Reply text={body} streaming={running} /> : running ? <Dots /> : <p className="text-muted-foreground">{fork.status === 'failed' ? '这一支没有写成。' : '这一支没有内容。'}</p>}
      </div>
      {fork.status === 'offered' && <Button size="sm" className="mt-3" aria-label={`用「${fork.angle}」`} onClick={() => act(() => api('POST', `/forks/${fork.id}/choose`))}><Check />就用这个</Button>}
    </li>
  )
}
