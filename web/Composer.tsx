import { ArrowUp, ChevronDown, GitFork, Square, Users } from 'lucide-react'
import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { submit } from './actions.tsx'
import { api, type Act, type RoomDetail } from './api.ts'
import { Avatar, Button, cn, hasMouse, Menu, MenuItem } from './components/ui.tsx'
import { clearSentDraft, setDraft, useDraft } from './drafts.ts'

/** 有键盘鼠标时回车发送，Shift+回车换行。输入法选词的回车不算。 */
export const submitOnEnter = (send: () => void) => (event: KeyboardEvent<HTMLTextAreaElement>) => {
  if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229 || !hasMouse()) return
  event.preventDefault()
  send()
}

export function Composer({ detail, act, onSent }: { detail: RoomDetail; act: Act; onSent: () => void }) {
  const { id, members } = detail
  const draft = useDraft(id)
  /** 空表示不点名。 */
  const [target, setTarget] = useState('')
  const [wide, setWide] = useState(false)
  const [sending, setSending] = useState(false)
  const box = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { if (hasMouse()) box.current?.focus() }, [id])

  const active = detail.rounds.at(-1)?.status === 'active'
  const text = draft.text.trim()
  // 只 @ 了一位时，就请 TA 回答。
  const mentioned = members.filter((agent) => text.includes(`@${agent.name}`))
  const speaker = members.find((agent) => agent.id === target) ?? (mentioned.length === 1 ? mentioned[0] : undefined)
  // 多想几种要有一位具体的成员来想。
  const thinker = speaker ?? (wide ? members[0] : undefined)

  const send = async () => {
    if (text === '' || sending) return
    setSending(true)
    onSent()
    await act(async () => {
      if (await submit(`/rooms/${id}/say`, { text, ...(thinker ? { targetId: thinker.id } : {}), ...(wide ? { mode: 'wide' } : {}) })) {
        clearSentDraft(id, draft)
        setWide(false)
      }
    })
    setSending(false)
  }

  return (
    <form className="mx-auto w-full max-w-3xl px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:px-4" onSubmit={(event) => { event.preventDefault(); void send() }}>
      <div className="rounded-2xl border bg-background p-1.5 shadow-sm focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/20">
        <textarea ref={box} aria-label="要说的话" rows={1} maxLength={20000} value={draft.text}
          placeholder={active ? '插一句，会打断正在说的人' : wide ? `请${thinker!.name}给出三种想法，你来挑` : members.length > 1 && !speaker ? '说点什么，或用 @名字 点名' : `和${(speaker ?? members[0]!).name}说点什么`}
          className="field-sizing-content block max-h-[35dvh] min-h-10 w-full resize-none bg-transparent px-2.5 py-2 text-[15px] leading-6 outline-none placeholder:text-muted-foreground"
          onChange={(event) => setDraft(id, event.target.value)} onKeyDown={submitOnEnter(() => void send())} />
        <div className="flex items-center gap-1">
          {members.length > 1 && (
            <Menu align="start" trigger={
              <Button variant="ghost" size="sm" aria-label={`谁来说：${thinker?.name ?? '不点名'}`}>
                {thinker ? <Avatar id={thinker.id} name={thinker.name} size="sm" className="-ml-1 size-5" /> : <Users />}{thinker?.name ?? '不点名'}<ChevronDown className="size-3!" />
              </Button>
            }>
              <MenuItem onSelect={() => setTarget('')}><Users /><span>不点名<small className="block text-xs text-muted-foreground">主持人安排，想说的人也会自己开口</small></span></MenuItem>
              {members.map((agent) => (
                <MenuItem key={agent.id} onSelect={() => setTarget(agent.id)}>
                  <Avatar id={agent.id} name={agent.name} size="sm" /><span className="min-w-0">请{agent.name}说<small className="block truncate text-xs text-muted-foreground">{agent.intro}</small></span>
                </MenuItem>
              ))}
            </Menu>
          )}
          <Button variant="ghost" size="sm" aria-pressed={wide} className={cn(wide && 'bg-growth text-growth-foreground hover:bg-growth')} onClick={() => setWide(!wide)}><GitFork />多想几种</Button>
          <span className="flex-1" />
          {active && <Button size="icon" aria-label="停止" className="rounded-xl" onClick={() => act(() => api('POST', `/rooms/${id}/stop`))}><Square className="fill-current" /></Button>}
          {(!active || text !== '') && <Button type="submit" variant="primary" size="icon" aria-label="发送" className="rounded-xl" disabled={text === '' || sending}><ArrowUp /></Button>}
        </div>
      </div>
    </form>
  )
}
