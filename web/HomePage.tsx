import { ArrowUp, Check, Hand, Leaf, Sprout } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ask } from './actions.tsx'
import { api, type Act, type State } from './api.ts'
import { Avatar, Button, cn, hasMouse } from './components/ui.tsx'
import { clearSentDraft, currentDraft, setDraft, useDraft } from './drafts.ts'
import { nameOf } from './experiences.tsx'
import { ROLES } from '../core/roles.ts'
import { submitOnEnter } from './Composer.tsx'

const NEW = 'new'
const EXAMPLES = ['我想做一个帮人坚持运动的小工具，从哪里切入？', '帮我看看这个周计划哪里不现实', '这段自我介绍怎么改得更像我自己']

/** 从问题开始：写下想聊的，选好请谁来，一步开始讨论。 */
export function HomePage({ state, act, memberId, menu }: { state: State; act: Act; memberId: string; menu: ReactNode }) {
  const draft = useDraft(NEW)
  const box = useRef<HTMLTextAreaElement>(null)
  const [starting, setStarting] = useState(false)
  // 默认请上次一起讨论的成员；第一次使用时推荐三位分工不同的。
  const [chosen, setChosen] = useState<readonly string[]>(() => {
    if (state.agents.some((agent) => agent.id === memberId)) return [memberId]
    const last = state.threads.find((thread) => thread.memberIds.length > 0)?.memberIds
    if (last) return last
    return state.agents.length > 0 ? [state.agents[0]!.id] : ROLES.slice(0, 3).map((role) => role.name)
  })
  useEffect(() => { if (hasMouse()) box.current?.focus() }, [])

  const roles = ROLES.filter((role) => !state.agents.some((agent) => agent.name === role.name))
  const toggle = (key: string) => setChosen(chosen.includes(key) ? chosen.filter((item) => item !== key) : [...chosen, key])
  const text = draft.text.trim()
  const members = [
    ...state.agents.filter((agent) => chosen.includes(agent.id)).map((agent) => ({ agentId: agent.id })),
    ...roles.filter((role) => chosen.includes(role.name)),
  ]
  const ready = text !== '' && members.length > 0 && !starting

  const start = async () => {
    if (!ready) return
    setStarting(true)
    await act(async () => {
      const thread = await api<{ id: string }>('POST', '/threads', { title: titleOf(text), members })
      // 先把问题放进新讨论的输入框，没发出去时也不会丢。
      setDraft(thread.id, draft.text)
      clearSentDraft(NEW, draft)
      const placed = currentDraft(thread.id)
      location.hash = `thread/${thread.id}`
      if (await ask(thread.id, { text, excluded: [] })) clearSentDraft(thread.id, placed)
    })
    setStarting(false)
  }

  const recent = state.experiences.filter((item) => item.origin === 'auto' && item.enabled === 1 && item.replacedBy === null)
    .sort((a, b) => b.createdAt - a.createdAt).slice(0, 3)

  return (
    <div className="flex h-full flex-col overflow-y-auto">
      <div className="px-4 pt-2 md:hidden">{menu}</div>
      <div className="mx-auto w-full max-w-2xl px-4 pb-12 pt-6 md:pt-[12vh]">
        <h1 className="text-2xl font-semibold tracking-tight md:text-[28px]">今天想和团队聊什么？</h1>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">知道的人会站出来说，其他人保持安静。他们也会从你的反馈里学到东西。</p>

        <div className="mt-6 rounded-2xl border bg-background p-2 shadow-sm focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/20">
          <textarea ref={box} aria-label="想聊的内容" rows={3} maxLength={20000} value={draft.text} placeholder="写下一个问题、想法，或者贴上一段材料"
            className="field-sizing-content max-h-[40dvh] min-h-20 w-full resize-none bg-transparent px-3 py-2 text-[15px] leading-7 outline-none placeholder:text-muted-foreground"
            onChange={(event) => setDraft(NEW, event.target.value)} onKeyDown={submitOnEnter(() => void start())} />
          <div className="flex items-center justify-between gap-3 pl-3">
            <span className="text-xs text-muted-foreground">{members.length === 0 ? '至少请一位成员' : members.length === 1 ? '一对一' : `${members.length} 位成员，自动接话`}</span>
            <Button variant="primary" disabled={!ready} onClick={() => void start()}>开始讨论<ArrowUp /></Button>
          </div>
        </div>
        {text === '' && state.threads.length === 0 && (
          <div className="mt-3 flex flex-wrap gap-2">
            {EXAMPLES.map((item) => <Button key={item} size="sm" className="h-auto whitespace-normal py-1.5 text-left font-normal text-muted-foreground" onClick={() => { setDraft(NEW, item); box.current?.focus() }}>{item}</Button>)}
          </div>
        )}

        {!state.threads.some((thread) => thread.demo === 1) && (
          <button type="button" className="mt-4 flex w-full items-center gap-3 rounded-xl border border-growth-border bg-growth p-3 text-left text-sm leading-6"
            onClick={() => act(async () => { location.hash = `thread/${(await api<{ id: string }>('POST', '/demo')).id}` })}>
            <Hand className="size-5 shrink-0 text-growth-foreground" />
            <span><strong className="font-medium">看一个示例：没人问，TA 也会站出来</strong><span className="block text-xs leading-5 text-muted-foreground">方案快定下来时，一位没说话的成员想起在别处知道的事。没有问题时，大家保持安静。</span></span>
          </button>
        )}

        {state.agents.length > 0 && (
          <Group title="合作过的成员">
            {state.agents.map((agent) => (
              <Choice key={agent.id} id={agent.id} name={agent.name} intro={agent.intro || '还没有写定位'} checked={chosen.includes(agent.id)} onToggle={() => toggle(agent.id)}
                learned={state.experiences.filter((item) => item.ownerId === agent.id && item.enabled === 1 && item.replacedBy === null).length} />
            ))}
          </Group>
        )}
        {roles.length > 0 && (
          <Group title={state.agents.length > 0 ? '再请一位新成员' : '请谁一起聊'}>
            {roles.map((role) => <Choice key={role.name} id={role.name} name={role.name} intro={role.intro} checked={chosen.includes(role.name)} onToggle={() => toggle(role.name)} learned={0} />)}
          </Group>
        )}

        {recent.length > 0 && (
          <section aria-label="最近学到的" className="mt-8">
            <h2 className="flex items-center gap-1.5 text-sm font-medium"><Sprout className="size-4 text-growth-foreground" />团队最近学到的</h2>
            <ul className="mt-2 divide-y divide-growth-border rounded-xl border border-growth-border bg-growth">
              {recent.map((item) => (
                <li key={item.id} className="px-4 py-3 text-sm leading-6">
                  <p>{item.text}</p>
                  <p className="text-xs text-muted-foreground">
                    {nameOf(state, item.ownerId)}{item.uses > 0 && `，已用在 ${item.uses} 次回答里`}
                  </p>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </div>
  )
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-6">
      <h2 className="text-sm font-medium">{title}</h2>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">{children}</div>
    </section>
  )
}

function Choice({ id, name, intro, learned, checked, onToggle }: { id: string; name: string; intro: string; learned: number; checked: boolean; onToggle: () => void }) {
  return (
    <button type="button" role="checkbox" aria-checked={checked} aria-label={name} onClick={onToggle}
      className={cn('flex items-center gap-3 rounded-xl border p-3 text-left transition-colors hover:bg-muted/60', checked && 'border-primary bg-growth hover:bg-growth')}>
      <Avatar id={id} name={name} />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2 text-sm font-medium">{name}
          {learned > 0 && <span className="inline-flex items-center gap-0.5 text-xs font-normal text-growth-foreground"><Leaf className="size-3" />{learned} 条经验</span>}
        </span>
        <span className="block truncate text-xs text-muted-foreground">{intro}</span>
      </span>
      <span className={cn('grid size-5 shrink-0 place-items-center rounded-full border', checked && 'border-primary bg-primary text-primary-foreground')}>{checked && <Check className="size-3" />}</span>
    </button>
  )
}

/** 用问题的开头当标题，之后可以改。 */
function titleOf(text: string): string {
  const line = text.split('\n')[0]!.trim()
  const short = /^.{4,24}?[。？！?!]/u.exec(line)?.[0].replace(/[。！!]$/, '') ?? line
  return [...short].length > 24 ? `${[...short].slice(0, 24).join('')}…` : short
}
