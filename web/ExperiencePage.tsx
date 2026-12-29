import { Plus } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import type { Act, State } from './api.ts'
import { PageHeader } from './components/PageHeader.tsx'
import { Button, inputStyle } from './components/ui.tsx'
import { ExperienceEditor, ExperienceList } from './experiences.tsx'

export function ExperiencePage({ state, act, menu }: { state: State; act: Act; menu: ReactNode }) {
  const [filter, setFilter] = useState('')
  const [adding, setAdding] = useState(false)
  const items = state.experiences
    .filter((item) => filter === '' || (filter === 'all' ? item.ownerId === null : item.ownerId === filter))
    .sort((a, b) => b.createdAt - a.createdAt)
  return (
    <div className="flex h-full flex-col">
      <PageHeader menu={menu} title="经验库"><Button size="sm" onClick={() => setAdding(true)}><Plus />新增</Button></PageHeader>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl px-4 py-6">
          <p className="text-sm leading-6 text-muted-foreground">讨论停下来后，成员会从你的反馈里总结做法，记在这里，下次自动带上。学错了可以改，也可以删。</p>
          <select aria-label="筛选" className={`${inputStyle} my-4 w-auto`} value={filter} onChange={(event) => setFilter(event.target.value)}>
            <option value="">全部经验</option>
            <option value="all">全体成员</option>
            {state.agents.map((agent) => <option key={agent.id} value={agent.id}>仅{agent.name}</option>)}
          </select>
          <ExperienceList state={state} act={act} items={items} empty="这里还没有经验。在讨论里指出哪里不对、说说你的偏好，成员就会记下来。" />
        </div>
      </div>
      {adding && <ExperienceEditor state={state} act={act} ownerId={filter === 'all' || filter === '' ? null : filter} onClose={() => setAdding(false)} />}
    </div>
  )
}
