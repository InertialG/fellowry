import { Check, Leaf, Plus, Trash2, UserMinus, UserPlus } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { api, type Act, type Agent, type State, type ThreadDetail } from './api.ts'
import { Avatar, Button, Drawer, Field, inputStyle, Modal } from './components/ui.tsx'
import { inUse } from './experiences.tsx'
import { ROLES } from '../core/roles.ts'

const personalOf = (state: State, agentId: string) => state.experiences.filter((item) => item.ownerId === agentId && inUse(item))

/** 邀请成员。合作过的排在前面，直接看到 TA 会带来什么。 */
export function Invite({ detail, state, act, onClose }: { detail: ThreadDetail; state: State; act: Act; onClose: () => void }) {
  const [waiting, setWaiting] = useState(false)
  const others = state.agents.filter((agent) => !detail.members.some((member) => member.id === agent.id))
  const roles = ROLES.filter((role) => !state.agents.some((agent) => agent.name === role.name))
  const shared = state.experiences.filter((item) => item.ownerId === null && inUse(item)).length
  const invite = async (body: object) => {
    if (waiting) return
    setWaiting(true)
    const done = await act(() => api('POST', `/threads/${detail.id}/members`, body))
    setWaiting(false)
    if (done) onClose()
  }
  const row = 'w-full rounded-xl border p-3 text-left transition-colors hover:border-primary hover:bg-muted/50 disabled:opacity-50'
  return (
    <Modal open onClose={onClose} title="邀请成员" description={detail.latestTurn?.status === 'active' ? '现在加入新成员，会使正在生成的回答作废。' : shared > 0 ? `每位成员都会带上团队共有的 ${shared} 条经验。` : undefined}>
      {others.length > 0 && (
        <section aria-label="合作过的成员">
          <h3 className="mb-2 text-xs font-medium text-muted-foreground">合作过的成员</h3>
          <ul className="grid gap-2">
            {others.map((agent) => {
              const personal = personalOf(state, agent.id)
              const joined = state.threads.filter((thread) => thread.memberIds.includes(agent.id))
              return (
                <li key={agent.id}>
                  <button disabled={waiting} className={row} aria-label={`邀请${agent.name}`} onClick={() => invite({ agentId: agent.id })}>
                    <span className="flex items-center gap-3">
                      <Avatar id={agent.id} name={agent.name} />
                      <span className="min-w-0 flex-1 text-sm"><strong className="font-medium">{agent.name}</strong>
                        <span className="block truncate text-xs text-muted-foreground">{agent.intro || (joined[0] ? `参与过「${joined[0].title}」` : '还没有写定位')}</span>
                      </span>
                      <Plus className="size-4 text-muted-foreground" />
                    </span>
                    {personal.length > 0 && (
                      <span className="mt-2.5 block rounded-lg bg-growth px-3 py-2 text-xs leading-5">
                        <span className="flex items-center gap-1 font-medium text-growth-foreground"><Leaf className="size-3" />会带来 {personal.length} 条自己的经验</span>
                        {personal.slice(-2).reverse().map((item) => <span key={item.id} className="mt-0.5 block truncate">{item.text}</span>)}
                      </span>
                    )}
                  </button>
                </li>
              )
            })}
          </ul>
        </section>
      )}
      <section aria-label="新成员" className={others.length > 0 ? 'mt-5' : ''}>
        <h3 className="mb-2 text-xs font-medium text-muted-foreground">新成员</h3>
        <ul className="grid gap-2 sm:grid-cols-2">
          {[...roles, null].map((role) => (
            <li key={role?.name ?? ''}>
              <button disabled={waiting} className={row} aria-label={role ? `邀请${role.name}` : '邀请空白成员'} onClick={() => invite(role ?? {})}>
                <span className="flex items-center gap-3">
                  {role ? <Avatar id={role.name} name={role.name} /> : <span className="grid size-9 shrink-0 place-items-center rounded-full border border-dashed"><Plus className="size-4 text-muted-foreground" /></span>}
                  <span className="min-w-0 text-sm"><strong className="font-medium">{role?.name ?? '空白成员'}</strong><span className="line-clamp-2 text-xs leading-5 text-muted-foreground">{role?.intro ?? '自己写定位和工作说明'}</span></span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      </section>
    </Modal>
  )
}

/** 讨论的成员，和大家都看得到的公共状态。 */
export function ThreadInfo({ detail, state, act, onClose, onInvite }: { detail: ThreadDetail; state: State; act: Act; onClose: () => void; onInvite: () => void }) {
  const [removing, setRemoving] = useState<Agent | null>(null)
  const [sealed, setSealed] = useState(detail.sealed === 1)
  const archived = detail.archivedAt !== null
  const active = detail.latestTurn?.status === 'active'
  return (
    <Drawer open onClose={onClose} title="成员和公告">
      <div className="grid gap-6 px-5 pb-6 pt-2">
        <section aria-label="成员">
          <ul className="grid gap-1">
            {detail.members.map((agent) => (
              <li key={agent.id} className="flex items-center gap-3 rounded-lg py-1.5">
                <Avatar id={agent.id} name={agent.name} />
                <a href={`#member/${agent.id}`} className="min-w-0 flex-1 text-sm"><strong className="font-medium">{agent.name}</strong>
                  <span className="block truncate text-xs text-muted-foreground">{agent.intro || '还没有写定位'}</span>
                </a>
                {personalOf(state, agent.id).length > 0 && <span className="inline-flex items-center gap-0.5 text-xs text-growth-foreground"><Leaf className="size-3" />{personalOf(state, agent.id).length}</span>}
                {!archived && <Button variant="ghost" size="icon-sm" aria-label={`移出 ${agent.name}`} onClick={() => setRemoving(agent)}><UserMinus /></Button>}
              </li>
            ))}
          </ul>
          {!archived && <Button className="mt-2 w-full" onClick={onInvite}><UserPlus />邀请成员</Button>}
        </section>
        <Background detail={detail} act={act} />
        <Notes detail={detail} act={act} />
        <label className="flex items-start gap-2.5 text-sm leading-6">
          <input type="checkbox" className="mt-1 size-4 shrink-0 accent-primary" checked={sealed} onChange={(event) => { setSealed(event.target.checked); void act(() => api('POST', `/threads/${detail.id}/sealed`, { sealed: event.target.checked })).then((done) => { if (!done) setSealed(detail.sealed === 1) }) }} />
          <span>这里的事不带到别处<span className="block text-xs leading-5 text-muted-foreground">平时，成员在别的讨论里发现与这里有关的问题时，会主动说出来。</span></span>
        </label>
      </div>
      {removing && (
        <Modal open onClose={() => setRemoving(null)} title={`把${removing.name}移出讨论？`} description={`说过的话和个人经验会保留，之后可以再邀请。${active ? '正在生成的回答会作废。' : ''}`}>
          <div className="flex justify-end gap-2">
            <Button onClick={() => setRemoving(null)}>取消</Button>
            <Button variant="danger" onClick={async () => { if (await act(() => api('DELETE', `/threads/${detail.id}/members/${removing.id}`))) setRemoving(null) }}>移出</Button>
          </div>
        </Modal>
      )}
    </Drawer>
  )
}

const KIND = { fact: '事实', decision: '决定', open: '待定' } as const

/** 讨论里记下的事实和决定。很久没参与的成员靠它跟上，不必读完全部发言。 */
function Notes({ detail, act }: { detail: ThreadDetail; act: Act }) {
  const [text, setText] = useState('')
  const locked = detail.archivedAt !== null
  const add = async (event: FormEvent) => {
    event.preventDefault()
    if (await act(() => api('POST', `/threads/${detail.id}/notes`, { text }))) setText('')
  }
  return (
    <section aria-label="事实和决定" className="grid gap-2">
      <h3 className="text-sm font-medium">事实和决定</h3>
      <p className="text-xs leading-5 text-muted-foreground">讨论停下来后自动记下。你确认过的，每位成员每次都会看到；没确认的，只给久没参与的成员补课时参考。</p>
      <ul className="grid gap-1.5">
        {detail.notes.map((note) => (
          <li key={note.id} className="flex items-start gap-1 rounded-lg bg-muted py-1.5 pl-3 pr-1 text-sm leading-6">
            <span className="min-w-0 flex-1">{note.text}<small className="block text-xs text-muted-foreground">{KIND[note.kind]}{note.confirmed === 1 && '，已确认'}
              {note.sourceMessageId && <a className="ml-2 text-primary underline-offset-2 hover:underline" href={`#thread/${detail.id}/${note.sourceMessageId}`}>原话</a>}</small></span>
            {!locked && note.confirmed === 0 && <Button variant="ghost" size="icon-sm" aria-label={`确认：${note.text}`} onClick={() => act(() => api('POST', `/notes/${note.id}/confirm`))}><Check /></Button>}
            {!locked && <Button variant="ghost" size="icon-sm" aria-label={`删除：${note.text}`} onClick={() => act(() => api('DELETE', `/notes/${note.id}`))}><Trash2 /></Button>}
          </li>
        ))}
      </ul>
      {!locked && (
        <form className="flex gap-2" onSubmit={add}>
          <input aria-label="写一条事实或决定" maxLength={500} className={inputStyle} placeholder="例如：预算定为两万" value={text} onChange={(event) => setText(event.target.value)} />
          <Button type="submit" disabled={text.trim() === ''}>记下</Button>
        </form>
      )}
    </section>
  )
}

function Background({ detail, act }: { detail: ThreadDetail; act: Act }) {
  const [draft, setDraft] = useState({ text: detail.background, base: detail.background, version: detail.turnVersion })
  // 版本也会因提问等操作递增。只要背景原文没变，就用最新版本保存，不算冲突。
  const version = detail.background === draft.base ? detail.turnVersion : draft.version
  const save = async (event: FormEvent) => {
    event.preventDefault()
    const { text } = draft
    if (await act(() => api('PATCH', `/threads/${detail.id}`, { background: text, expectedVersion: version }))) {
      setDraft((current) => ({ ...current, base: text }))
    }
  }
  return (
    <form className="grid gap-2" onSubmit={save}>
      <Field label="公告" hint="每位成员每次都会看到，例如目标和限制。">
        <textarea rows={6} maxLength={20000} disabled={detail.archivedAt !== null} className={`${inputStyle} leading-6`} value={draft.text} onChange={(event) => setDraft({ ...draft, text: event.target.value })} />
      </Field>
      {draft.text !== draft.base && <Button type="submit" variant="primary" className="justify-self-end">保存公告</Button>}
    </form>
  )
}
