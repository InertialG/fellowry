import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { api, type Act, type Agent, type Experience, type Provided, type State } from './api.ts'
import { PageBar } from './ui.tsx'

type Draft = { text: string; condition: string; scope: '' | 'all' | 'agent'; agentId: string }

const toRef = ({ id, version }: Experience) => ({ id, version })
const nameIn = (state: State, agentId: string | null) => state.agents.find((agent) => agent.id === agentId)?.name ?? '成员'
export const scopeLabel = (state: State, item: Experience) => (item.ownerId === null ? '所有成员' : `仅${nameIn(state, item.ownerId)}`)

/** 新增和编辑共用。归属没有预选，必须由用户决定。 */
export function ExperienceEditor({ state, act, existing, text = '', sourceMessageId, suggestedAgentId = '', onClose }: {
  state: State; act: Act; existing?: Experience; text?: string
  sourceMessageId?: string; suggestedAgentId?: string; onClose: () => void
}) {
  const from = (item: Experience): Draft => ({
    text: item.text, condition: item.condition, scope: item.ownerId === null ? 'all' : 'agent', agentId: item.ownerId ?? '',
  })
  const [draft, setDraft] = useState<Draft>(() => (existing ? from(existing) : { text, condition: '', scope: '', agentId: suggestedAgentId }))
  /** 从打开时的版本开始编辑，别处的改动由服务端发现。 */
  const [version, setVersion] = useState(existing?.version)
  const [saving, setSaving] = useState(false)
  const root = useRef<HTMLFormElement>(null)
  useEffect(() => { root.current?.scrollIntoView({ block: 'nearest' }) }, [])
  const set = (change: Partial<Draft>) => setDraft({ ...draft, ...change })
  const complete = draft.text.trim() !== '' && (draft.scope === 'all' || (draft.scope === 'agent' && draft.agentId !== ''))

  const save = async (event: FormEvent) => {
    event.preventDefault()
    if (!complete || saving) return
    const body = {
      text: draft.text, condition: draft.condition, scope: draft.scope,
      ...(draft.scope === 'agent' ? { agentId: draft.agentId } : {}),
    }
    setSaving(true)
    const done = await act(() => (existing
      ? api('PATCH', `/experiences/${existing.id}`, { ...body, expectedVersion: version })
      : api('POST', '/experiences', { ...body, ...(sourceMessageId ? { sourceMessageId } : {}) })))
    setSaving(false)
    if (done) onClose()
  }

  return (
    <form ref={root} className="panel" onSubmit={save} aria-label={existing ? '编辑经验' : '保存经验'}>
      {/* 保存期间不可编辑，避免新改动被当成已保存。 */}
      <fieldset className="stack" disabled={saving}>
        <label>经验内容
          <textarea rows={4} value={draft.text} onChange={(event) => set({ text: event.target.value })} />
        </label>
        <label>什么时候适用（可不填）
          <input maxLength={500} placeholder="例如：探索产品方向时" value={draft.condition} onChange={(event) => set({ condition: event.target.value })} />
        </label>
        <div role="radiogroup" aria-label="谁来遵循" className="options choices">
          <span>谁来遵循</span>
          <label><input type="radio" name="scope" checked={draft.scope === 'all'} onChange={() => set({ scope: 'all' })} />所有成员</label>
          <label><input type="radio" name="scope" checked={draft.scope === 'agent'} onChange={() => set({ scope: 'agent' })} />仅一位成员</label>
          {draft.scope === 'agent' && (
            <select aria-label="哪位成员" value={draft.agentId} onChange={(event) => set({ agentId: event.target.value })}>
              <option value="">请选择</option>
              {state.agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
            </select>
          )}
        </div>
        {draft.scope === '' && <p className="hint">选好由谁遵循后才能保存。</p>}
        {draft.scope === 'all' && <p className="hint">以后新建的成员也会得到这条经验。</p>}
        {draft.scope === 'agent' && <p className="hint">只会提供给这位成员。成员在讨论里公开说出的内容，其他人仍能看到。</p>}
        <div className="row"><button className="primary" disabled={!complete}>保存经验</button><button type="button" onClick={onClose}>取消</button></div>
      </fieldset>
      {existing && existing.version !== version && (
        <p className="error">这条经验已在别处改动。
          <button type="button" onClick={() => { setDraft(from(existing)); setVersion(existing.version) }}>载入最新内容</button>
        </p>
      )}
    </form>
  )
}

/** 一条经验的正文、归属和来源。 */
function ExperienceBody({ item, state, children }: { item: Experience; state: State; children?: ReactNode }) {
  const source = state.threads.find((thread) => thread.id === item.sourceThreadId)
  return (
    <>
      <p className="text">{item.text}</p>
      <p className="hint">
        <strong>{scopeLabel(state, item)}</strong>
        {item.condition && `，适用：${item.condition}`}
        {item.enabled === 0 && '，已停用'}
        {source && <>，来自<a href={`#thread/${source.id}/${item.sourceMessageId}`}>「{source.title}」</a></>}
        {item.sourceDeleted === 1 && '，来源已删除'}
        {children}
      </p>
    </>
  )
}

export function ExperienceList({ state, act, items, newFor }: {
  state: State; act: Act; items: Experience[]; /** 新增时预填的成员。 */ newFor?: string
}) {
  /** 正在编辑或确认删除的那一条，new 表示新增。 */
  const [open, setOpen] = useState<{ id: string; mode: 'edit' | 'delete' } | null>(null)
  const close = () => setOpen(null)
  return (
    <div className="stack">
      {open?.id === 'new'
        ? <ExperienceEditor state={state} act={act} suggestedAgentId={newFor} onClose={close} />
        : <div><button onClick={() => setOpen({ id: 'new', mode: 'edit' })}>新增经验</button></div>}
      {items.length === 0 && <p className="hint">还没有经验。也可以在讨论的消息旁点「保存经验」。</p>}
      <ul className="cards">
        {items.map((item) => (
          <li key={item.id} className={item.enabled ? '' : 'off'}>
            {open?.id === item.id && open.mode === 'edit' ? (
              <ExperienceEditor state={state} act={act} existing={item} onClose={close} />
            ) : (
              <>
                <ExperienceBody item={item} state={state} />
                {open?.id === item.id ? (
                  <div className="panel" role="group" aria-label="确认删除经验">
                    <p>删除后不再提供给任何成员，正在使用它的回答会作废。已发布的消息不会改写，在原讨论里仍可能作为历史被读到。已经发给模型服务的内容无法撤回。</p>
                    <div className="row">
                      <button className="danger" onClick={async () => {
                        if (await act(() => api('DELETE', `/experiences/${item.id}`, { expectedVersion: item.version }))) close()
                      }}>确认删除</button>
                      <button onClick={close}>取消</button>
                    </div>
                  </div>
                ) : (
                  <div className="row small">
                    <button onClick={() => setOpen({ id: item.id, mode: 'edit' })}>编辑</button>
                    <button onClick={() => act(() => api('PATCH', `/experiences/${item.id}`, { expectedVersion: item.version, enabled: !item.enabled }))}>
                      {item.enabled ? '停用' : '启用'}
                    </button>
                    <button onClick={() => setOpen({ id: item.id, mode: 'delete' })}>删除</button>
                  </div>
                )}
              </>
            )}
          </li>
        ))}
      </ul>
    </div>
  )
}

export function ExperiencePage({ state, act }: { state: State; act: Act }) {
  const [filter, setFilter] = useState('')
  const items = state.experiences.filter((item) => filter === '' || (filter === 'all' ? item.ownerId === null : item.ownerId === filter))
  return (
    <article>
      <PageBar title="经验" />
      <label className="row">筛选
        <select value={filter} onChange={(event) => setFilter(event.target.value)}>
          <option value="">全部</option>
          <option value="all">所有成员共享</option>
          {state.agents.map((agent) => <option key={agent.id} value={agent.id}>仅{agent.name}</option>)}
        </select>
      </label>
      <ExperienceList key={filter} state={state} act={act} items={items} newFor={filter === 'all' ? '' : filter} />
    </article>
  )
}

/** 删除讨论前逐条列出派生经验，默认一并删除。 */
export function DeleteThread({ threadId, state, act, onClose }: { threadId: string; state: State; act: Act; onClose: () => void }) {
  const [kept, setKept] = useState<readonly string[]>([])
  const derived = state.experiences.filter((item) => item.sourceThreadId === threadId)
  const remove = async () => {
    const experiences = derived.map((item) => ({ ...toRef(item), keep: kept.includes(item.id) }))
    if (await act(() => api('DELETE', `/threads/${threadId}`, { experiences }))) location.hash = ''
  }
  return (
    <div className="panel" role="group" aria-label="确认删除讨论">
      <p>讨论里的消息会全部删除，无法恢复。已经发给模型服务的内容无法撤回。</p>
      {derived.length > 0 && (
        <>
          <p>有 {derived.length} 条经验来自这个讨论，默认一起删除，其他讨论里正在使用它们的回答会作废。想留下的请先检查内容，再勾选保留：</p>
          <ul className="cards">
            {derived.map((item) => (
              <li key={item.id}>
                <ExperienceBody item={item} state={state} />
                <label className="check">
                  <input type="checkbox" checked={kept.includes(item.id)}
                    onChange={(event) => setKept(event.target.checked ? [...kept, item.id] : kept.filter((id) => id !== item.id))} />
                  保留这条，并标为来源已删除
                </label>
              </li>
            ))}
          </ul>
        </>
      )}
      <div className="row"><button className="danger" onClick={remove}>确认删除讨论</button><button onClick={onClose}>取消</button></div>
    </div>
  )
}

export function DeleteMember({ agent, state, act }: { agent: Agent; state: State; act: Act }) {
  const [open, setOpen] = useState(false)
  if (!open) return <div><button onClick={() => setOpen(true)}>删除这位成员</button></div>
  const personal = state.experiences.filter((item) => item.ownerId === agent.id)
  const remove = async () => {
    if (await act(() => api('DELETE', `/agents/${agent.id}`, { experiences: personal.map(toRef) }))) location.hash = ''
  }
  return (
    <div className="panel" role="group" aria-label="确认删除成员">
      <p>{agent.name}会离开所有讨论，正在生成的回答作废。已发布的消息和共享经验保留，消息仍署原名。</p>
      {personal.length > 0 && (
        <>
          <p>以下 {personal.length} 条个人经验会一起删除。想留下的，请先改为所有成员或其他成员：</p>
          <ul className="cards">{personal.map((item) => <li key={item.id}><ExperienceBody item={item} state={state} /></li>)}</ul>
        </>
      )}
      <div className="row"><button className="danger" onClick={remove}>确认删除成员</button><button onClick={() => setOpen(false)}>取消</button></div>
    </div>
  )
}

/** 回答实际得到了哪些经验。只说明提供过，不代表模型采用了。 */
export function ProvidedList({ items }: { items: Provided[] }) {
  if (items.length === 0) return <p className="hint">本次没有提供经验。</p>
  return (
    <details>
      <summary>本次提供了 {items.length} 条经验</summary>
      <ul>
        {items.map((item) => (
          <li key={item.id}>
            <strong>{item.shared ? '所有成员' : '仅这位成员'}</strong>：
            {item.state === 'same' ? <span className="text">{item.text}</span>
              : item.state === 'changed' ? '这条经验之后有过改动，当时的内容不再显示' : '这条经验已删除'}
          </li>
        ))}
      </ul>
      <p className="hint">这里列出提供给成员的内容，不代表模型采用了哪一条。</p>
    </details>
  )
}
