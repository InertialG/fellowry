import { Leaf, MessageCirclePlus, MessagesSquare, Plus, Sprout } from 'lucide-react'
import { Tabs } from 'radix-ui'
import { useCallback, useState, type FormEvent, type ReactNode } from 'react'
import { api, type Act, type Agent, type AgentHistory, type Experience, type State } from './api.ts'
import { PageHeader } from './components/PageHeader.tsx'
import { Avatar, Badge, Button, cn, Field, inputStyle, when } from './components/ui.tsx'
import { DeleteMember, ExperienceEditor, ExperienceList, inUse } from './experiences.tsx'
import { useServer } from './live.ts'
import { ROLES } from '../core/roles.ts'

const ignore = () => {}

export function MemberPage({ agent, state, act, menu }: { agent: Agent; state: State; act: Act; menu: ReactNode }) {
  const read = useCallback(() => api<AgentHistory>('GET', `/agents/${agent.id}/history`), [agent.id])
  const [history] = useServer(read, ignore)
  const [adding, setAdding] = useState(false)
  const personal = state.experiences.filter((item) => item.ownerId === agent.id).sort((a, b) => b.createdAt - a.createdAt)
  const spoke = new Set(history?.threads.filter((thread) => thread.replies > 0).map((thread) => thread.id))
  // TA 参与的讨论里形成的团队经验，也算 TA 的一段经历。
  const learned = state.experiences.filter((item) => inUse(item) && (item.ownerId === agent.id || (item.ownerId === null && item.sourceThreadId !== null && spoke.has(item.sourceThreadId))))
  const stats = [
    ['参与讨论', history?.threads.length], ['发言', history?.threads.reduce((sum, thread) => sum + thread.replies, 0)],
    ['学到经验', learned.length], ['带着经验回答', history?.carried],
  ] as const
  const tab = 'h-10 border-b-2 border-transparent px-1 text-sm text-muted-foreground data-[state=active]:border-primary data-[state=active]:font-medium data-[state=active]:text-foreground'
  return (
    <div className="flex h-full flex-col">
      <PageHeader menu={menu} title={agent.name}><Button asChild size="sm"><a href={`#new/${agent.id}`}><MessageCirclePlus />一起聊</a></Button></PageHeader>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl px-4 py-6">
          <div className="flex items-center gap-4">
            <Avatar id={agent.id} name={agent.name} size="lg" />
            <div className="min-w-0">
              <h2 className="text-xl font-semibold">{agent.name}</h2>
              <p className="mt-0.5 text-sm leading-6 text-muted-foreground">{agent.intro || '还没有写定位。到「设定」里写一句，讨论时会更有分工。'}</p>
            </div>
          </div>
          <dl className="mt-6 grid grid-cols-2 gap-px overflow-hidden rounded-xl border bg-border sm:grid-cols-4">
            {stats.map(([label, value]) => (
              <div key={label} className="flex flex-col-reverse bg-background px-4 py-3">
                <dt className="text-xs text-muted-foreground">{label}</dt><dd className="text-xl font-semibold tabular-nums">{value ?? ' '}</dd>
              </div>
            ))}
          </dl>
          <Tabs.Root defaultValue="growth" className="mt-6">
            <Tabs.List className="flex gap-6 border-b">
              <Tabs.Trigger value="growth" className={tab}>成长</Tabs.Trigger>
              <Tabs.Trigger value="experiences" className={tab}>个人经验 {personal.length}</Tabs.Trigger>
              <Tabs.Trigger value="settings" className={tab}>设定</Tabs.Trigger>
            </Tabs.List>
            <Tabs.Content value="growth" className="py-5">{history && <Timeline agent={agent} history={history} learned={learned} />}</Tabs.Content>
            <Tabs.Content value="experiences" className="grid gap-4 py-5">
              <div className="flex items-center justify-between gap-3">
                <p className="text-sm text-muted-foreground">只有{agent.name}会带上。全体共有的在<a className="text-primary underline underline-offset-4" href="#experiences">经验库</a>。</p>
                <Button size="sm" onClick={() => setAdding(true)}><Plus />新增</Button>
              </div>
              <ExperienceList state={state} act={act} items={personal} empty={`${agent.name}还没有自己的经验。聊的时候指出哪里不对，TA 会记下来。`} />
            </Tabs.Content>
            <Tabs.Content value="settings" className="py-5"><Settings agent={agent} state={state} act={act} /></Tabs.Content>
          </Tabs.Root>
        </div>
      </div>
      {adding && <ExperienceEditor state={state} act={act} ownerId={agent.id} onClose={() => setAdding(false)} />}
    </div>
  )
}

type Entry = { key: string; at: number; icon: ReactNode; growth?: boolean; body: ReactNode }

/** 从新到旧：参与了哪些讨论，在哪里学到了什么。 */
function Timeline({ agent, history, learned }: { agent: Agent; history: AgentHistory; learned: Experience[] }) {
  const titles = new Map(history.threads.map((thread) => [thread.id, thread.title]))
  const entries: Entry[] = [
    ...history.threads.map((thread) => ({
      key: thread.id, at: thread.firstAt, icon: <MessagesSquare />,
      body: <><a className="font-medium hover:underline" href={`#thread/${thread.id}`}>{thread.title}</a>
        <span className="block text-xs text-muted-foreground">{thread.replies > 0 ? `发言 ${thread.replies} 次` : '加入了讨论，还没有发言'}{thread.archivedAt !== null && '，已归档'}</span></>,
    })),
    ...learned.map((item) => ({
      key: item.id, at: item.createdAt, icon: <Leaf />, growth: true,
      body: (
        <>
          <span className="whitespace-pre-wrap">{item.text}</span>
          <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            {item.ownerId === null && <Badge tone="growth">全体成员</Badge>}
            {item.sourceThreadId && titles.has(item.sourceThreadId) ? <a className="hover:underline" href={`#thread/${item.sourceThreadId}/${item.sourceMessageId}`}>来自「{titles.get(item.sourceThreadId)}」</a> : item.origin === 'user' ? '你教的' : null}
            {item.uses > 0 && <span>用在 {item.uses} 次回答里</span>}
          </span>
        </>
      ),
    })),
    { key: 'created', at: history.createdAt, icon: <Sprout />, body: `${agent.name}加入团队` },
  ].sort((a, b) => b.at - a.at)
  return (
    <ol className="relative before:absolute before:bottom-4 before:left-[15px] before:top-4 before:w-px before:bg-border">
      {entries.map((entry) => (
        <li key={entry.key} className="relative flex gap-4 pb-5 last:pb-0">
          <span className={cn('grid size-8 shrink-0 place-items-center rounded-full border bg-background text-muted-foreground [&_svg]:size-3.5', entry.growth && 'border-growth-border bg-growth text-growth-foreground')}>{entry.icon}</span>
          <div className="min-w-0 flex-1 pt-1 text-sm leading-6">{entry.body}</div>
          <time className="shrink-0 pt-1.5 text-xs text-muted-foreground">{when(entry.at)}</time>
        </li>
      ))}
    </ol>
  )
}

function Settings({ agent, state, act }: { agent: Agent; state: State; act: Act }) {
  // 编辑从打开时的版本开始，保存时由服务端发现冲突。
  const [draft, setDraft] = useState(agent)
  /** 最近一次保存得到的内容。只有草稿仍是它时才算已保存。 */
  const [saved, setSaved] = useState<Agent | null>(null)
  const [deleting, setDeleting] = useState(false)
  const set = (change: Partial<Agent>) => setDraft({ ...draft, ...change })
  const save = (event: FormEvent) => {
    event.preventDefault()
    void act(async () => {
      const { name, intro, instructions, modelId, version } = draft
      const result = await api<Agent>('PATCH', `/agents/${agent.id}`, { name, intro, instructions, modelId, expectedVersion: version })
      // 保存期间又有编辑时保留编辑内容，只更新版本。
      setDraft((current) => (current === draft ? result : { ...current, version: result.version }))
      setSaved(result)
    })
  }
  return (
    <>
      <form className="grid gap-4" onSubmit={save}>
        {draft.version !== agent.version && (
          <p className="text-sm text-danger">资料已在别处改动。<button type="button" className="underline" onClick={() => setDraft(agent)}>载入最新内容</button></p>
        )}
        {draft.intro === '' && draft.instructions === '' && (
          <div className="rounded-xl border border-dashed p-4">
            <p className="text-sm">套用一个现成的角色，再按需要改：</p>
            <div className="mt-2 flex flex-wrap gap-2">
              {ROLES.map(({ name, intro, instructions }) => <Button key={name} size="sm" onClick={() => set({ intro, instructions })}>{intro.split('，')[0]}</Button>)}
            </div>
          </div>
        )}
        <Field label="姓名"><input required maxLength={50} className={inputStyle} value={draft.name} onChange={(event) => set({ name: event.target.value })} /></Field>
        <Field label="定位" hint="一句话，其他成员和自动接话都会看到。"><input maxLength={500} className={inputStyle} value={draft.intro} onChange={(event) => set({ intro: event.target.value })} /></Field>
        <Field label="工作说明" hint="只有这位成员自己看得到。"><textarea rows={6} maxLength={10000} className={`${inputStyle} leading-6`} value={draft.instructions} onChange={(event) => set({ instructions: event.target.value })} /></Field>
        <Field label="模型" hint="改工作说明或模型后，TA 正在生成的回答会作废。">
          <select className={inputStyle} value={draft.modelId} onChange={(event) => set({ modelId: event.target.value })}>
            {!state.models.some((model) => model.id === draft.modelId) && <option value={draft.modelId}>原来的模型目前不可用</option>}
            {state.models.map((model) => <option key={model.id} value={model.id}>{model.label}</option>)}
          </select>
        </Field>
        <div className="flex items-center gap-3">
          <Button type="submit" variant="primary">保存</Button>{saved === draft && <span role="status" className="text-sm text-muted-foreground">已保存</span>}
          <Button variant="ghost" className="ml-auto text-danger hover:text-danger" onClick={() => setDeleting(true)}>删除这位成员</Button>
        </div>
      </form>
      {deleting && <DeleteMember agent={agent} state={state} act={act} onClose={() => setDeleting(false)} />}
    </>
  )
}
