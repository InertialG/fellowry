import { useState, type FormEvent } from 'react'
import { api, type Act, type Agent, type State } from './api.ts'
import { DeleteMember, ExperienceList } from './experiences.tsx'
import { PageBar } from './ui.tsx'

export function MemberPage({ agent, state, act }: {
  agent: Agent; state: State; act: Act
}) {
  // 编辑从打开时的版本开始，保存时由服务端发现冲突。
  const [draft, setDraft] = useState(agent)
  /** 最近一次保存得到的内容。只有草稿仍是它时才算已保存。 */
  const [saved, setSaved] = useState<Agent | null>(null)
  const set = (change: Partial<Agent>) => setDraft({ ...draft, ...change })
  const threads = state.threads.filter((thread) => thread.memberIds.includes(agent.id))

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
    <article>
      <PageBar title={agent.name} />
      <form className="stack" onSubmit={save}>
        <label>姓名<input required maxLength={50} value={draft.name} onChange={(event) => set({ name: event.target.value })} /></label>
        <label>简介<input maxLength={500} value={draft.intro} onChange={(event) => set({ intro: event.target.value })} /></label>
        <label>工作说明
          <textarea rows={5} maxLength={10000} value={draft.instructions} onChange={(event) => set({ instructions: event.target.value })} />
        </label>
        <label>模型
          <select value={draft.modelId} onChange={(event) => set({ modelId: event.target.value })}>
            {!state.models.some((model) => model.id === draft.modelId) && <option value={draft.modelId}>原来的模型目前不可用</option>}
            {state.models.map((model) => <option key={model.id} value={model.id}>{model.label}</option>)}
          </select>
        </label>
        <p className="hint">修改工作说明或模型后，这位成员正在生成的回答会作废。改名和改简介不影响。</p>
        <div className="row"><button className="primary">保存</button>{saved === draft && <span className="hint">已保存</span>}</div>
      </form>
      {draft.version !== agent.version && (
        <p className="error">资料已在别处改动。<button onClick={() => setDraft(agent)}>载入最新内容</button></p>
      )}
      <h3>参与的讨论</h3>
      {threads.length === 0 && <p className="hint">目前没有参与任何讨论。</p>}
      <ul>{threads.map((thread) => <li key={thread.id}><a href={`#thread/${thread.id}`}>{thread.title}</a>{thread.archivedAt !== null && '（已归档）'}</li>)}</ul>
      <section aria-label="个人经验">
        <h3>个人经验</h3>
        <p className="hint">只提供给{agent.name}。所有成员共享的经验在<a href="#experiences">经验页</a>。</p>
        <ExperienceList state={state} act={act} newFor={agent.id} items={state.experiences.filter((item) => item.ownerId === agent.id)} />
      </section>
      <DeleteMember agent={agent} state={state} act={act} />
    </article>
  )
}
