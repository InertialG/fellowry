import { Pin, Plus, Trash2, UserMinus, UserPlus } from 'lucide-react'
import { useState, type FormEvent, type ReactNode } from 'react'
import { ROLES } from '../core/roles.ts'
import { api, type Act, type Agent, type RoomDetail, type State } from './api.ts'
import { Avatar, Button, Drawer, Field, inputStyle, Modal } from './components/ui.tsx'

/** 确认后不能撤回的操作。 */
export function Confirm({ title, description, action, onConfirm, onClose }: { title: string; description: ReactNode; action: string; onConfirm: () => Promise<boolean>; onClose: () => void }) {
  return (
    <Modal open onClose={onClose} title={title} description={description}>
      <div className="flex justify-end gap-2">
        <Button onClick={onClose}>取消</Button>
        <Button variant="danger" onClick={async () => { if (await onConfirm()) onClose() }}>{action}</Button>
      </div>
    </Modal>
  )
}

export function NameRoom({ title, description, value, action = '保存', onSave, onClose }: {
  title: string; description?: string; value: string; action?: string; onSave: (title: string) => Promise<boolean>; onClose: () => void
}) {
  const [name, setName] = useState(value)
  const save = async (event: FormEvent) => {
    event.preventDefault()
    if (await onSave(name)) onClose()
  }
  return (
    <Modal open onClose={onClose} title={title} description={description}>
      <form className="grid gap-4" onSubmit={save}>
        <Field label="标题"><input autoFocus required maxLength={100} className={inputStyle} value={name} onChange={(event) => setName(event.target.value)} /></Field>
        <div className="flex justify-end gap-2"><Button onClick={onClose}>取消</Button><Button type="submit" variant="primary" disabled={name.trim() === ''}>{action}</Button></div>
      </form>
    </Modal>
  )
}

export function DeleteRoom({ detail, act, onClose }: { detail: RoomDetail; act: Act; onClose: () => void }) {
  return (
    <Confirm title="删除这个讨论？" action="删除" onClose={onClose}
      description="讨论内容和成员在这里的记忆会一并删除，不能恢复。成员整理过的笔记里可能还留有要点，可以到成员页查看和忘掉。分出去的讨论不受影响。"
      onConfirm={() => act(async () => {
        await api('DELETE', `/rooms/${detail.id}`)
        location.hash = ''
      })} />
  )
}

/** 邀请成员。合作过的排在前面。 */
export function Invite({ detail, state, act, onClose }: { detail: RoomDetail; state: State; act: Act; onClose: () => void }) {
  const [waiting, setWaiting] = useState(false)
  // 示例里的人和事都是编的，不和用户自己的成员混在一起。
  const others = state.agents.filter((agent) => agent.demo === detail.demo && !detail.members.some((member) => member.id === agent.id))
  const roles = ROLES.filter((role) => !state.agents.some((agent) => agent.demo === detail.demo && agent.name === role.name))
  const invite = async (body: object) => {
    if (waiting) return
    setWaiting(true)
    const done = await act(() => api('POST', `/rooms/${detail.id}/members`, body))
    setWaiting(false)
    if (done) onClose()
  }
  const row = (key: string, label: string, avatar: ReactNode, name: string, intro: string, body: object) => (
    <li key={key}>
      <button disabled={waiting} aria-label={label} onClick={() => invite(body)}
        className="flex w-full items-center gap-3 rounded-xl border p-3 text-left transition-colors hover:border-primary hover:bg-muted/50 disabled:opacity-50">
        {avatar}<span className="min-w-0 text-sm"><strong className="font-medium">{name}</strong><span className="line-clamp-2 text-xs leading-5 text-muted-foreground">{intro}</span></span>
      </button>
    </li>
  )
  return (
    <Modal open onClose={onClose} title="邀请成员" description="新来的成员会看到公告、公共记录和最近的发言。">
      {others.length > 0 && (
        <section aria-label="合作过的成员" className="mb-5">
          <h3 className="mb-2 text-xs font-medium text-muted-foreground">合作过的成员，会带着在别处的记忆</h3>
          <ul className="grid gap-2">{others.map((agent) => row(agent.id, `邀请${agent.name}`, <Avatar id={agent.id} name={agent.name} />, agent.name, agent.intro || '还没有写定位', { agentId: agent.id }))}</ul>
        </section>
      )}
      <section aria-label="新成员">
        <h3 className="mb-2 text-xs font-medium text-muted-foreground">新成员</h3>
        <ul className="grid gap-2 sm:grid-cols-2">
          {roles.map((role) => row(role.name, `邀请${role.name}`, <Avatar id={role.name} name={role.name} />, role.name, role.intro, role))}
          {row('blank', '邀请空白成员', <span className="grid size-9 shrink-0 place-items-center rounded-full border border-dashed"><Plus className="size-4 text-muted-foreground" /></span>, '空白成员', '自己写定位和工作说明', {})}
        </ul>
      </section>
    </Modal>
  )
}

/** 讨论的成员，和大家都看得到的公共状态。 */
export function RoomInfo({ detail, act, onClose, onInvite }: { detail: RoomDetail; act: Act; onClose: () => void; onInvite: () => void }) {
  const [removing, setRemoving] = useState<Agent | null>(null)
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
                <Button variant="ghost" size="icon-sm" aria-label={`移出 ${agent.name}`} onClick={() => setRemoving(agent)}><UserMinus /></Button>
              </li>
            ))}
          </ul>
          <Button className="mt-2 w-full" onClick={onInvite}><UserPlus />邀请成员</Button>
        </section>
        <Notice detail={detail} act={act} />
        <Facts detail={detail} act={act} />
      </div>
      {removing && (
        <Confirm title={`把${removing.name}移出讨论？`} description="说过的话会保留，TA 也还记得在这里的经历，之后可以再邀请。" action="移出" onClose={() => setRemoving(null)}
          onConfirm={() => act(() => api('DELETE', `/rooms/${detail.id}/members/${removing.id}`))} />
      )}
    </Drawer>
  )
}

function Notice({ detail, act }: { detail: RoomDetail; act: Act }) {
  const [text, setText] = useState(detail.notice)
  const save = (event: FormEvent) => {
    event.preventDefault()
    void act(() => api('PATCH', `/rooms/${detail.id}`, { notice: text }))
  }
  return (
    <form className="grid gap-2" onSubmit={save}>
      <Field label="公告" hint="目标、限制这类每位成员都该知道的事。改动后会告诉每位成员。">
        <textarea rows={5} maxLength={20000} className={`${inputStyle} leading-6`} value={text} onChange={(event) => setText(event.target.value)} />
      </Field>
      {text !== detail.notice && <Button type="submit" variant="primary" className="justify-self-end">保存公告</Button>}
    </form>
  )
}

/** 讨论里定下的事。很久没来的成员靠它跟上，不必读完全部发言。 */
function Facts({ detail, act }: { detail: RoomDetail; act: Act }) {
  const [text, setText] = useState('')
  const add = async (event: FormEvent) => {
    event.preventDefault()
    if (await act(() => api('POST', `/rooms/${detail.id}/facts`, { text }))) setText('')
  }
  return (
    <section aria-label="公共记录" className="grid gap-2">
      <h3 className="text-sm font-medium">公共记录</h3>
      <p className="text-xs leading-5 text-muted-foreground">每轮结束后自动更新。很久没来的成员靠它跟上，不读全部发言。你写的不会被自动改掉。</p>
      <ul className="grid gap-1.5">
        {detail.facts.map((fact) => (
          <li key={fact.id} className="flex items-start gap-1 rounded-lg bg-muted py-1.5 pl-3 pr-1 text-sm leading-6">
            <span className="min-w-0 flex-1">{fact.fixed === 1 && <Pin aria-label="你写的" className="mr-1 inline size-3 text-muted-foreground" />}{fact.text}</span>
            <Button variant="ghost" size="icon-sm" aria-label={`删除：${fact.text}`} onClick={() => act(() => api('DELETE', `/facts/${fact.id}`))}><Trash2 /></Button>
          </li>
        ))}
      </ul>
      <form className="flex gap-2" onSubmit={add}>
        <input aria-label="写一条记录" maxLength={500} className={inputStyle} placeholder="例如：预算定为两万" value={text} onChange={(event) => setText(event.target.value)} />
        <Button type="submit" disabled={text.trim() === ''}>记下</Button>
      </form>
    </section>
  )
}
