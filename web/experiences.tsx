import { ArrowUpRight, Pencil, Quote, RotateCcw, Trash2, Undo2 } from 'lucide-react'
import { useState, type FormEvent, type ReactNode } from 'react'
import { toast } from 'sonner'
import { api, type Act, type Agent, type Experience, type State } from './api.ts'
import { Badge, Button, cn, Field, inputStyle, Modal, when } from './components/ui.tsx'

type Draft = { text: string; condition: string; owner: string }

const toRef = ({ id, version }: Experience) => ({ id, version })
/** 经验属于谁。 */
export const nameOf = (state: State, ownerId: string | null) => (ownerId === null ? '全体成员' : state.agents.find((agent) => agent.id === ownerId)?.name ?? '已删除的成员')
export const inUse = (item: Experience) => item.enabled === 1 && item.replacedBy === null

/** 新增和编辑共用。 */
export function ExperienceEditor({ state, act, existing, ownerId = null, onClose }: {
  state: State; act: Act; existing?: Experience; /** 新增时预选的成员。 */ ownerId?: string | null; onClose: () => void
}) {
  const from = (item: Experience): Draft => ({ text: item.text, condition: item.condition, owner: item.ownerId ?? '' })
  const [draft, setDraft] = useState<Draft>(() => (existing ? from(existing) : { text: '', condition: '', owner: ownerId ?? '' }))
  /** 从打开时的版本开始编辑，别处的改动由服务端发现。 */
  const [version, setVersion] = useState(existing?.version)
  const [saving, setSaving] = useState(false)
  const set = (change: Partial<Draft>) => setDraft({ ...draft, ...change })

  const save = async (event: FormEvent) => {
    event.preventDefault()
    if (draft.text.trim() === '' || saving) return
    const body = {
      text: draft.text, condition: draft.condition, scope: draft.owner === '' ? 'all' : 'agent',
      ...(draft.owner === '' ? {} : { agentId: draft.owner }),
    }
    setSaving(true)
    const done = await act(() => (existing
      ? api('PATCH', `/experiences/${existing.id}`, { ...body, expectedVersion: version })
      : api('POST', '/experiences', body)))
    setSaving(false)
    if (done) onClose()
  }

  return (
    <Modal open onClose={onClose} title={existing ? '编辑经验' : '新增经验'}>
      <form className="grid gap-4" onSubmit={save}>
        {existing && existing.version !== version && (
          <p className="text-sm text-danger">这条经验已在别处改动。
            <button type="button" className="underline" onClick={() => { setDraft(from(existing)); setVersion(existing.version) }}>载入最新内容</button>
          </p>
        )}
        <Field label="做法"><textarea required autoFocus rows={4} maxLength={2000} disabled={saving} className={cn(inputStyle, 'leading-6')} value={draft.text} onChange={(event) => set({ text: event.target.value })} /></Field>
        <Field label="什么时候适用" hint="可以不填。"><input maxLength={500} disabled={saving} className={inputStyle} placeholder="例如：讨论产品方向时" value={draft.condition} onChange={(event) => set({ condition: event.target.value })} /></Field>
        <Field label="谁来遵循" hint={draft.owner === '' ? '以后新加入的成员也会遵循。' : '只提供给这位成员。TA 在讨论里说出来的内容，其他人仍能看到。'}>
          <select className={inputStyle} disabled={saving} value={draft.owner} onChange={(event) => set({ owner: event.target.value })}>
            <option value="">全体成员</option>
            {state.agents.map((agent) => <option key={agent.id} value={agent.id}>仅{agent.name}</option>)}
          </select>
        </Field>
        <div className="flex justify-end gap-2"><Button onClick={onClose}>取消</Button><Button type="submit" variant="primary" disabled={saving || draft.text.trim() === ''}>保存</Button></div>
      </form>
    </Modal>
  )
}

/** 撤回一条刚学到的经验。被它取代的旧经验会恢复。 */
export async function withdraw(act: Act, state: State, item: Experience): Promise<void> {
  const restored = state.experiences.some((old) => old.replacedBy === item.id)
  if (await act(() => api('DELETE', `/experiences/${item.id}`, { expectedVersion: item.version }))) {
    toast.success(restored ? '已撤回，原来的经验恢复使用' : '已撤回，以后不会再带入')
  }
}

/** 一条经验：做法、适用情况、归属、来源和用过多少次。 */
export function ExperienceCard({ item, state, act, compact }: { item: Experience; state: State; act: Act; /** 用在讨论里刚学到时。 */ compact?: boolean }) {
  const [mode, setMode] = useState<'' | 'edit' | 'delete'>('')
  const source = state.threads.find((thread) => thread.id === item.sourceThreadId)
  const replacement = state.experiences.find((other) => other.id === item.replacedBy)
  const replaced = state.experiences.find((other) => other.replacedBy === item.id)
  /** 早先整段保存的和后来总结出的讲同一处时，由用户决定要不要换。 */
  const refined = item.raw === 1 && inUse(item) ? state.experiences.find((other) => other.id === item.refinedBy) : undefined
  const rough = state.experiences.find((other) => other.refinedBy === item.id && other.raw === 1 && inUse(other))
  const retire = async (old: Experience) => {
    if (await act(() => api('PATCH', `/experiences/${old.id}`, { expectedVersion: old.version, enabled: false }))) toast.success('已停用旧的，在经验库里可以恢复')
  }
  const patch = (body: object) => act(() => api('PATCH', `/experiences/${item.id}`, { expectedVersion: item.version, ...body }))
  return (
    <li className={cn('px-4 py-3.5', !inUse(item) && 'text-muted-foreground')}>
      <p className={cn('whitespace-pre-wrap text-sm leading-6 [overflow-wrap:anywhere]', item.raw === 1 && 'line-clamp-3')}>{item.text}</p>
      {item.raw === 1 && inUse(item) && !refined && <p className="mt-1 text-xs leading-5 text-muted-foreground">这是早先整段存下的回答，没有提炼过。可以编辑成一句做法。</p>}
      {(refined ?? rough) && (
        <p className="mt-2 flex flex-wrap items-center gap-x-2 rounded-lg bg-muted/70 px-3 py-2 text-xs leading-5 text-muted-foreground">
          <span className="min-w-0 [overflow-wrap:anywhere]">{refined ? `同一处已经总结出：「${refined.text}」` : '你早先在同一处整段保存过一条回答。'}</span>
          <button className="text-primary underline-offset-4 hover:underline" onClick={() => retire(refined ? item : rough!)}>{refined ? '用新的，停用这条' : '停用旧的'}</button>
        </p>
      )}
      {item.condition && <p className="mt-0.5 text-xs leading-5 text-muted-foreground">适用：{item.condition}</p>}
      {replaced && <p className="mt-1 text-xs leading-5 text-muted-foreground">更新了原来的：<s>{replaced.text}</s></p>}
      {item.sourceText && item.raw === 0 && !compact && source && (
        <a href={`#thread/${source.id}/${item.sourceMessageId}`} className="mt-2 flex items-start gap-2 rounded-lg bg-muted/70 px-3 py-2 text-xs leading-5 text-muted-foreground hover:bg-muted">
          <Quote className="mt-1 size-3 shrink-0" />
          <span className="min-w-0"><span className="line-clamp-2">{item.sourceText}</span><span className="mt-0.5 flex items-center gap-0.5 text-foreground/80"><span className="truncate">你在「{source.title}」里说的</span><ArrowUpRight className="size-3 shrink-0" /></span></span>
        </a>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-x-1.5 gap-y-1">
        <Badge tone={item.ownerId === null ? 'growth' : 'muted'}>{nameOf(state, item.ownerId)}</Badge>
        {!compact && <Badge>{item.origin === 'auto' ? '讨论中学到' : item.raw === 1 ? '整段保存' : '你写的'}</Badge>}
        {replacement ? <Badge>已被新经验取代</Badge> : item.enabled === 0 && <Badge>已停用</Badge>}
        {item.sourceDeleted === 1 && <Badge>来源已删除</Badge>}
        {!compact && <span className="px-1 text-xs text-muted-foreground">{when(item.createdAt)}{item.uses > 0 && `，用在 ${item.uses} 次回答里`}</span>}
        <span className="ml-auto flex">
          {compact && item.sourceMessageId && <Button variant="ghost" size="sm" onClick={() => document.getElementById(item.sourceMessageId!)?.scrollIntoView({ block: 'center', behavior: 'smooth' })}><Quote />来源</Button>}
          {!compact && (inUse(item)
            ? <Button variant="ghost" size="sm" onClick={() => patch({ enabled: false })}>停用</Button>
            : <Button variant="ghost" size="sm" onClick={() => patch({ enabled: true })}><RotateCcw />恢复</Button>)}
          <Button variant="ghost" size="sm" onClick={() => setMode('edit')}><Pencil />{compact ? '修改' : '编辑'}</Button>
          {compact ? <Button variant="ghost" size="sm" onClick={() => withdraw(act, state, item)}><Undo2 />撤回</Button>
            : <Button variant="ghost" size="icon-sm" aria-label="删除" onClick={() => setMode('delete')}><Trash2 /></Button>}
        </span>
      </div>
      {mode === 'edit' && <ExperienceEditor state={state} act={act} existing={item} onClose={() => setMode('')} />}
      {mode === 'delete' && (
        <Modal open onClose={() => setMode('')} title="删除这条经验？"
          description={`删除后不再带入任何讨论，正在使用它的回答会作废。${replaced ? '被它取代的旧经验会恢复使用。' : ''}已经发出的消息不会改动，发给模型服务的内容无法撤回。`}>
          <p className="rounded-lg bg-muted px-3 py-2 text-sm leading-6">{item.text}</p>
          <div className="mt-4 flex justify-end gap-2">
            <Button onClick={() => setMode('')}>取消</Button>
            <Button variant="danger" onClick={() => act(() => api('DELETE', `/experiences/${item.id}`, { expectedVersion: item.version }))}>删除</Button>
          </div>
        </Modal>
      )}
    </li>
  )
}

export function ExperienceList({ items, empty, ...rest }: { items: Experience[]; empty: ReactNode; state: State; act: Act }) {
  if (items.length === 0) return <p className="rounded-xl border border-dashed px-4 py-8 text-center text-sm leading-6 text-muted-foreground">{empty}</p>
  return <ul className="divide-y rounded-xl border">{items.map((item) => <ExperienceCard key={item.id} item={item} {...rest} />)}</ul>
}

/** 删除讨论前逐条列出由它产生的经验，默认一并删除。 */
export function DeleteThread({ threadId, state, act, onClose }: { threadId: string; state: State; act: Act; onClose: () => void }) {
  const [kept, setKept] = useState<readonly string[]>([])
  const derived = state.experiences.filter((item) => item.sourceThreadId === threadId)
  const remove = async () => {
    const experiences = derived.map((item) => ({ ...toRef(item), keep: kept.includes(item.id) }))
    if (await act(() => api('DELETE', `/threads/${threadId}`, { experiences }))) location.hash = ''
  }
  return (
    <Modal open onClose={onClose} title="删除这个讨论？" description="讨论里的消息会全部删除，无法恢复。已经发给模型服务的内容无法撤回。">
      {derived.length > 0 && (
        <>
          <p className="text-sm leading-6">有 {derived.length} 条经验来自这个讨论，默认一起删除。想留下的请勾选：</p>
          <ul className="mt-2 divide-y rounded-xl border">
            {derived.map((item) => (
              <li key={item.id}>
                <label className="flex cursor-pointer items-start gap-3 px-4 py-3 text-sm leading-6">
                  <input type="checkbox" className="mt-1.5 size-4 accent-primary" checked={kept.includes(item.id)}
                    onChange={(event) => setKept(event.target.checked ? [...kept, item.id] : kept.filter((id) => id !== item.id))} />
                  <span>{item.text}<span className="block text-xs text-muted-foreground">{nameOf(state, item.ownerId)}</span></span>
                </label>
              </li>
            ))}
          </ul>
        </>
      )}
      <div className="mt-4 flex justify-end gap-2"><Button onClick={onClose}>取消</Button><Button variant="danger" onClick={remove}>删除讨论</Button></div>
    </Modal>
  )
}

export function DeleteMember({ agent, state, act, onClose }: { agent: Agent; state: State; act: Act; onClose: () => void }) {
  const personal = state.experiences.filter((item) => item.ownerId === agent.id)
  const remove = async () => {
    if (await act(() => api('DELETE', `/agents/${agent.id}`, { experiences: personal.map(toRef) }))) location.hash = ''
  }
  return (
    <Modal open onClose={onClose} title={`删除${agent.name}？`} description="TA 会离开所有讨论，正在生成的回答作废。说过的话和全体成员的经验会保留。">
      {personal.length > 0 && (
        <>
          <p className="text-sm leading-6">以下 {personal.length} 条个人经验会一起删除。想留下的，请先改为全体成员：</p>
          <ul className="mt-2 divide-y rounded-xl border">{personal.map((item) => <li key={item.id} className="px-4 py-3 text-sm leading-6">{item.text}</li>)}</ul>
        </>
      )}
      <div className="mt-4 flex justify-end gap-2"><Button onClick={onClose}>取消</Button><Button variant="danger" onClick={remove}>删除成员</Button></div>
    </Modal>
  )
}
