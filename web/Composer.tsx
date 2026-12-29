import { ArrowUp, ChevronDown, Leaf, Square, Users } from 'lucide-react'
import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { ask } from './actions.tsx'
import { api, type Act, type State, type ThreadDetail } from './api.ts'
import { Avatar, Button, hasMouse, Menu, MenuItem, Popover } from './components/ui.tsx'
import { clearSentDraft, setDraft, useDraft } from './drafts.ts'
import { inUse, nameOf } from './experiences.tsx'

/** 有键盘鼠标时回车发送，Shift+回车换行。输入法选词的回车不算。 */
export const submitOnEnter = (submit: () => void) => (event: KeyboardEvent<HTMLTextAreaElement>) => {
  if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229 || !hasMouse()) return
  event.preventDefault()
  submit()
}

export function Composer({ detail, state, act, onSent }: { detail: ThreadDetail; state: State; act: Act; onSent: () => void }) {
  const { id, members, latestTurn } = detail
  const draft = useDraft(id)
  /** 空表示自动接话。 */
  const [target, setTarget] = useState('')
  const [excluded, setExcluded] = useState<readonly string[]>([])
  const [sending, setSending] = useState(false)
  const box = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { if (hasMouse()) box.current?.focus() }, [id])

  const active = latestTurn?.status === 'active'
  const text = draft.text.trim()
  const chosen = members.find((agent) => agent.id === target)
  // 只 @ 了一位时，就请 TA 回答。
  const mentioned = members.filter((agent) => text.includes(`@${agent.name}`))
  const speaker = chosen ?? (mentioned.length === 1 ? mentioned[0] : undefined)
  const applicable = state.experiences.filter((item) => inUse(item) &&
    (item.ownerId === null || (speaker ? item.ownerId === speaker.id : members.some((agent) => agent.id === item.ownerId))))
  const carried = applicable.filter((item) => !excluded.includes(item.id))

  const send = async () => {
    if (text === '' || sending) return
    setSending(true)
    onSent()
    await act(async () => {
      if (await ask(id, { text, excluded, ...(speaker ? { targetId: speaker.id } : {}) })) {
        clearSentDraft(id, draft)
        setExcluded([])
      }
    })
    setSending(false)
  }

  return (
    <form className="mx-auto w-full max-w-3xl px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:px-4" onSubmit={(event) => { event.preventDefault(); void send() }}>
      <div className="rounded-2xl border bg-background p-1.5 shadow-sm focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/20">
        <textarea ref={box} aria-label="问题" rows={1} maxLength={20000} value={draft.text}
          placeholder={active ? '插一句，会打断当前的回答' : members.length > 1 && !chosen ? '说点什么，或用 @名字 点名' : `和${(chosen ?? members[0]!).name}说点什么`}
          className="field-sizing-content block max-h-[35dvh] min-h-10 w-full resize-none bg-transparent px-2.5 py-2 text-[15px] leading-6 outline-none placeholder:text-muted-foreground"
          onChange={(event) => setDraft(id, event.target.value)} onKeyDown={submitOnEnter(() => void send())} />
        <div className="flex items-center gap-1">
          {members.length > 1 && (
            <Menu align="start" trigger={
              <Button variant="ghost" size="sm" aria-label={`谁来回答：${speaker?.name ?? '自动接话'}`}>
                {speaker ? <Avatar id={speaker.id} name={speaker.name} size="sm" className="-ml-1 size-5" /> : <Users />}{speaker?.name ?? '自动接话'}<ChevronDown className="size-3!" />
              </Button>
            }>
              <MenuItem onSelect={() => setTarget('')}><Users /><span>自动接话<small className="block text-xs text-muted-foreground">由合适的成员依次回答，最多三次</small></span></MenuItem>
              {members.map((agent) => (
                <MenuItem key={agent.id} onSelect={() => setTarget(agent.id)}>
                  <Avatar id={agent.id} name={agent.name} size="sm" /><span className="min-w-0">只请{agent.name}<small className="block truncate text-xs text-muted-foreground">{agent.intro}</small></span>
                </MenuItem>
              ))}
            </Menu>
          )}
          {applicable.length > 0 && (
            <Popover trigger={<Button variant="ghost" size="sm" aria-label={`带入的经验：${carried.length} 条`}><Leaf />{carried.length} 条经验</Button>}>
              <p className="text-sm font-medium">这次会带入的经验</p>
              <p className="mt-0.5 text-xs leading-5 text-muted-foreground">取消勾选只影响这一次。太多放不下时，优先带与问题相关的。</p>
              <ul className="mt-2 grid gap-1">
                {applicable.map((item) => (
                  <li key={item.id}>
                    <label className="flex cursor-pointer items-start gap-2.5 rounded-lg px-1 py-1.5 text-sm leading-5 hover:bg-muted">
                      <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" checked={!excluded.includes(item.id)}
                        onChange={(event) => setExcluded(event.target.checked ? excluded.filter((other) => other !== item.id) : [...excluded, item.id])} />
                      <span className="min-w-0"><span className="line-clamp-3">{item.text}</span><small className="text-xs text-muted-foreground">{nameOf(state, item.ownerId)}</small></span>
                    </label>
                  </li>
                ))}
              </ul>
            </Popover>
          )}
          <span className="flex-1" />
          {active && <Button size="icon" aria-label="停止" className="rounded-xl" onClick={() => act(() => api('POST', `/turns/${latestTurn.id}/stop`))}><Square className="fill-current" /></Button>}
          {(!active || text !== '') && <Button type="submit" variant="primary" size="icon" aria-label="发送" className="rounded-xl" disabled={text === '' || sending}><ArrowUp /></Button>}
        </div>
      </div>
    </form>
  )
}
