import { GitMerge, MessageCirclePlus, NotebookPen, Settings2, Trash2 } from 'lucide-react'
import { useCallback, useState, type FormEvent, type ReactNode } from 'react'
import { ROLES } from '../core/roles.ts'
import { withConsent } from './actions.tsx'
import { api, type Act, type Agent, type Fork, type SegmentRow, type State, type Tree } from './api.ts'
import { PageHeader } from './components/PageHeader.tsx'
import { Avatar, Button, cn, colorOf, Field, inputStyle, Modal, when } from './components/ui.tsx'
import { useServer } from './live.ts'
import { Confirm } from './panels.tsx'

const ignore = () => {}
const wan = (count: number) => (count < 10_000 ? count.toLocaleString() : `${(count / 10_000).toFixed(1)} 万`)

export function MemberPage({ agent, state, act, menu }: { agent: Agent; state: State; act: Act; menu: ReactNode }) {
  const read = useCallback(() => api<Tree>('GET', `/agents/${agent.id}/tree`), [agent.id])
  const [tree] = useServer(read, ignore)
  const [editing, setEditing] = useState(false)
  const folding = tree?.forks.some((item) => item.kind === 'fold' && item.status === 'running')
  const stats = tree && [
    ['主干长度', `${wan(tree.size)}`, 'token，估算'],
    ['分过', `${wan(tree.total.forks)} 支`, `${wan(tree.total.quiet)} 支想过没说`],
    ['读过', `${wan(tree.total.input)}`, 'token'],
    ['来自缓存', tree.total.input > 0 ? `${Math.round((tree.total.cached / tree.total.input) * 100)}%` : '还没有', '这部分便宜得多'],
  ]
  return (
    <div className="flex h-full flex-col">
      <PageHeader menu={menu} title={agent.name}>
        <Button size="sm" onClick={() => setEditing(true)}><Settings2 />设定</Button>
        {agent.demo === 0 && <Button asChild size="sm"><a href={`#new/${agent.id}`}><MessageCirclePlus />一起聊</a></Button>}
      </PageHeader>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl px-4 py-6">
          <div className="flex items-center gap-4">
            <Avatar id={agent.id} name={agent.name} size="lg" />
            <div className="min-w-0">
              <h2 className="text-xl font-semibold">{agent.name}</h2>
              <p className="mt-0.5 text-sm leading-6 text-muted-foreground">{agent.intro || '还没有写定位。到「设定」里写一句，讨论时会更有分工。'}</p>
            </div>
          </div>
          {stats && (
            <dl className="mt-6 grid grid-cols-2 gap-px overflow-hidden rounded-xl border bg-border sm:grid-cols-4">
              {stats.map(([label, value, note]) => (
                <div key={label} className="bg-background px-4 py-3">
                  <dt className="text-xs text-muted-foreground">{label}</dt><dd className="mt-0.5 text-xl font-semibold tabular-nums">{value}</dd><dd className="text-xs text-muted-foreground">{note}</dd>
                </div>
              ))}
            </dl>
          )}
          <div className="mt-8 flex items-start justify-between gap-3">
            <div>
              <h3 className="text-sm font-medium">{agent.name}的记忆</h3>
              <p className="mt-0.5 text-xs leading-5 text-muted-foreground">一条主干跨所有讨论，最新的在上面。每次想事情都从主干分一支：说了就并回来，没说就丢掉。</p>
            </div>
            <Button size="sm" disabled={!tree || folding || tree.segments.filter((item) => item.folded === 0).length === 0} onClick={() => act(() => withConsent(() => api('POST', `/agents/${agent.id}/fold`)))}><NotebookPen />{folding ? '正在整理' : '整理成笔记'}</Button>
          </div>
          {tree && <Trunk tree={tree} state={state} act={act} name={agent.name} />}
        </div>
      </div>
      {editing && <Settings agent={agent} state={state} act={act} onClose={() => setEditing(false)} />}
    </div>
  )
}

/** 主干画成一条竖线，没并回的分支是旁边的虚线短枝，挂在它们分出的位置上。 */
function Trunk({ tree, state, act, name }: { tree: Tree; state: State; act: Act; name: string }) {
  const rows = tree.segments.filter((item) => item.folded === 0)
  const folded = tree.segments.filter((item) => item.folded === 1)
  /** 分出的那一段已经整理进笔记时挂在笔记上，被忘掉时挂在它前面一段。 */
  const placeOf = (base: number) => rows.some((item) => item.position === base) ? base
    : (folded.some((item) => item.position === base) ? rows.find((item) => item.position > base)?.position : undefined) ?? rows.findLast((item) => item.position < base)?.position ?? 0
  const loose = tree.forks.filter((item) => item.kind !== 'fold' && item.absorbed === 0 && item.status !== 'merged' && !(item.kind === 'speak' && item.draft === ''))
  const twigs = Map.groupBy(loose, (item) => placeOf(item.base))
  const titleOf = (roomId: string | null) => state.rooms.find((item) => item.id === roomId)?.title
  return (
    <ol aria-label="主干" className="relative mt-5 before:absolute before:bottom-3 before:left-[7px] before:top-3 before:w-0.5 before:rounded before:bg-primary/35">
      {rows.toReversed().map((item, index, all) => (
        <li key={item.id}>
          <Twigs forks={twigs.get(item.position) ?? []} titleOf={titleOf} />
          <Segment item={item} act={act} title={titleOf(item.roomId)} fork={tree.forks.find((fork) => fork.id === item.forkId)}
            sources={item.kind === 'note' ? folded.filter((old) => old.position <= item.position && old.position > (all[index + 1]?.position ?? 0)).length : 0} />
        </li>
      ))}
      <li>
        <Twigs forks={twigs.get(0) ?? []} titleOf={titleOf} />
        <p className="relative pb-1 pl-8 text-xs leading-6 text-muted-foreground"><Dot color="var(--primary)" />{rows.length === 0 ? `${name}还没有说过话。说过的、读过的会从这里长出来。` : '起点'}</p>
      </li>
    </ol>
  )
}

const Dot = ({ color, className }: { color: string; className?: string }) => <span aria-hidden="true" style={{ background: color }} className={cn('absolute left-0 top-1.5 size-4 rounded-full border-3 border-background', className)} />

function Segment({ item, title, fork, sources, act }: { item: SegmentRow; title: string | undefined; fork: Fork | undefined; sources: number; act: Act }) {
  const [asking, setAsking] = useState(false)
  const note = item.kind === 'note'
  const silent = fork?.kind === 'judge'
  const head = note ? `笔记，由前面 ${sources} 段整理而成` : silent ? '读过，没开口' : fork?.sourceRoomId ? '说了，用到别处的事' : '说了'
  return (
    <div className="segment relative pb-4 pl-8">
      <Dot color={note ? 'var(--foreground)' : colorOf(item.roomId ?? '')} />
      <details className="group rounded-xl border bg-background transition-colors open:bg-panel hover:border-ring/50">
        <summary className="block list-none px-3.5 py-2.5 [&::-webkit-details-marker]:hidden">
          <span className="flex items-center gap-2 text-xs text-muted-foreground">
            {note ? <NotebookPen className="size-3.5" /> : <GitMerge className="size-3.5" />}
            <span className="min-w-0 flex-1 truncate">{title && <strong className="mr-1.5 font-medium text-foreground">{title}</strong>}{head}</span>
            <time className="shrink-0">{when(item.createdAt)}</time>
          </span>
          <span className="mt-1 line-clamp-2 text-sm leading-6 group-open:hidden">{silent ? fork.thought : item.output}</span>
        </summary>
        <div className="grid gap-3 px-3.5 pb-3 text-sm leading-6">
          {!note && <div><h4 className="text-xs text-muted-foreground">当时读到的</h4><p className="max-h-60 overflow-y-auto whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">{item.input}</p></div>}
          <div><h4 className="text-xs text-muted-foreground">{note ? '笔记' : silent ? '心里想的' : '说的话'}</h4><p className="max-h-96 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{silent ? fork.thought : item.output}</p></div>
          <p className="flex items-center gap-1">
            {item.roomId && title && <Button asChild variant="ghost" size="sm" className="-ml-2"><a href={`#room/${item.roomId}`}>去这个讨论</a></Button>}
            <Button variant="ghost" size="sm" className="ml-auto hover:text-danger" onClick={() => setAsking(true)}><Trash2 />让 TA 忘掉</Button>
          </p>
        </div>
      </details>
      {asking && <Confirm title="让 TA 忘掉这一段？" action="忘掉" onClose={() => setAsking(false)} onConfirm={() => act(() => api('DELETE', `/segments/${item.id}`))}
        description={note ? '这份笔记和整理前的原文会一起删除，不能恢复。讨论里的发言不受影响。' : '以后 TA 不再记得这一段，不能恢复。讨论里的发言不受影响。'} />}
    </div>
  )
}

const SHOWN = 3
function Twigs({ forks, titleOf }: { forks: readonly Fork[]; titleOf: (id: string | null) => string | undefined }) {
  const [all, setAll] = useState(false)
  if (forks.length === 0) return null
  const list = forks.toReversed()
  return (
    <ul className="grid gap-1.5 pb-3">
      {(all ? list : list.slice(0, SHOWN)).map((fork) => (
        <li key={fork.id} className="twig relative pl-14 text-xs leading-5 text-muted-foreground">
          <span aria-hidden="true" className="absolute left-2 top-2.5 h-[calc(100%-2px)] w-8 rounded-tl-xl border-l border-t border-dashed border-muted-foreground/50" />
          <span aria-hidden="true" className="absolute left-9 top-1.5 size-2 rounded-full border border-muted-foreground/60 bg-background" />
          <span className="line-clamp-2">
            {titleOf(fork.roomId) && <a className="hover:underline" href={`#room/${fork.roomId}`}>{titleOf(fork.roomId)}</a>}{'：'}
            {fork.status === 'running' ? '正在想' : fork.status === 'failed' ? '没想完' : fork.angle ? `「${fork.angle}」没被选中` : fork.thought || '没有特别的想法'}
          </span>
          {fork.input ? <span className="text-[11px] opacity-80">{fork.status === 'raised' ? '想说' : fork.angle ? '草稿' : `没说${fork.hold && `，${fork.hold}`}`} · 读 {wan(fork.input)} token{fork.cached !== null && `，${Math.round((fork.cached / fork.input) * 100)}% 来自缓存`}</span> : null}
        </li>
      ))}
      {!all && forks.length > SHOWN && <li className="pl-14"><button className="text-xs text-primary underline-offset-4 hover:underline" onClick={() => setAll(true)}>还有 {forks.length - SHOWN} 支</button></li>}
    </ul>
  )
}

function Settings({ agent, state, act, onClose }: { agent: Agent; state: State; act: Act; onClose: () => void }) {
  // 编辑从打开时的版本开始，保存时由服务端发现冲突。
  const [draft, setDraft] = useState(agent)
  const [deleting, setDeleting] = useState(false)
  const set = (change: Partial<Agent>) => setDraft({ ...draft, ...change })
  const save = async (event: FormEvent) => {
    event.preventDefault()
    const { name, intro, instructions, modelId, version } = draft
    if (await act(() => api('PATCH', `/agents/${agent.id}`, { name, intro, instructions, modelId, expectedVersion: version }))) onClose()
  }
  if (deleting) {
    return <Confirm title={`删除${agent.name}？`} description="TA 的记忆会全部删除，不能恢复。在各个讨论里说过的话会保留。" action="删除" onClose={() => setDeleting(false)}
      onConfirm={() => act(async () => { await api('DELETE', `/agents/${agent.id}`); location.hash = '' })} />
  }
  return (
    <Modal open onClose={onClose} title={`${agent.name}的设定`}>
      <form className="grid gap-4" onSubmit={save}>
        {draft.version !== agent.version && <p className="text-sm text-danger">资料已在别处改动。<button type="button" className="underline" onClick={() => setDraft(agent)}>载入最新内容</button></p>}
        {draft.intro === '' && draft.instructions === '' && (
          <div className="rounded-xl border border-dashed p-4">
            <p className="text-sm">套用一个现成的角色，再按需要改：</p>
            <div className="mt-2 flex flex-wrap gap-2">{ROLES.map(({ name, intro, instructions }) => <Button key={name} size="sm" onClick={() => set({ intro, instructions })}>{intro.split('，')[0]}</Button>)}</div>
          </div>
        )}
        <Field label="姓名"><input required maxLength={50} className={inputStyle} value={draft.name} onChange={(event) => set({ name: event.target.value })} /></Field>
        <Field label="定位" hint="一句话，其他成员和主持人都会看到。"><input maxLength={500} className={inputStyle} value={draft.intro} onChange={(event) => set({ intro: event.target.value })} /></Field>
        <Field label="工作说明" hint="只有 TA 自己看得到。"><textarea rows={6} maxLength={10000} className={`${inputStyle} leading-6`} value={draft.instructions} onChange={(event) => set({ instructions: event.target.value })} /></Field>
        <Field label="模型" hint="改定位、工作说明或模型后，下一次要重读一遍记忆，之后恢复便宜。">
          <select className={inputStyle} value={draft.modelId} onChange={(event) => set({ modelId: event.target.value })}>
            {!state.models.some((model) => model.id === draft.modelId) && <option value={draft.modelId}>原来的模型目前不可用</option>}
            {state.models.map((model) => <option key={model.id} value={model.id}>{model.label}</option>)}
          </select>
        </Field>
        <div className="flex items-center gap-3">
          <Button variant="ghost" className="-ml-3 text-danger hover:text-danger" onClick={() => setDeleting(true)}>删除这位成员</Button>
          <Button type="submit" variant="primary" className="ml-auto">保存</Button>
        </div>
      </form>
    </Modal>
  )
}
