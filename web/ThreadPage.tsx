import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { api, ApiError, type Preview, type State, type ThreadDetail, type Turn } from './api.ts'
import { clearSentDraft, setDraft, useDraft } from './drafts.ts'

const REASONS: Record<string, string> = {
  user_stopped: '已停止，未发布回答。',
  background_changed: '固定背景已修改，这次回答作废。',
  members_changed: '讨论成员有变动，这次回答作废。',
  agent_changed: '该成员的工作说明或模型已修改，这次回答作废。',
  outdated: '讨论内容已变动，这次回答作废。',
  server_restarted: '服务重启，这次回答中断。',
  timeout: '等待模型超时。',
  provider_error: '模型服务返回错误。',
  empty_reply: '模型返回了空内容。',
}

export function ThreadPage({ id, state, act }: {
  id: string; state: State; act: (work: () => Promise<unknown>) => Promise<boolean>
}) {
  const [detail, setDetail] = useState<ThreadDetail | null>(null)
  const [missing, setMissing] = useState(false)
  const draft = useDraft(id)
  /** 正在确认重发的那一轮。 */
  const [retryId, setRetryId] = useState('')
  const [chosen, setChosen] = useState('')
  const [sending, setSending] = useState(false)
  const [preview, setPreview] = useState<Preview | string | null>(null)
  /** 网络中断时不知道是否已送达，同样内容再次发送须沿用同一编号。 */
  const operation = useRef({ key: '', id: '' })

  const load = useCallback(async () => {
    try {
      setDetail(await api<ThreadDetail>('GET', `/threads/${id}`))
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 404) setMissing(true)
    }
  }, [id])
  useEffect(() => {
    void load()
    const timer = setInterval(load, 1000)
    return () => clearInterval(timer)
  }, [load])

  const members = detail?.members ?? []
  const target = members.length === 1 ? members[0] : members.find((agent) => agent.id === chosen)
  const turn = detail?.latestTurn ?? null
  const active = turn?.status === 'active'
  const unanswered = turn !== null && !active && turn.status !== 'done'
  const retryOf = unanswered && turn.id === retryId ? turn.id : undefined
  const text = draft.text.trim()

  useEffect(() => {
    setPreview(null)
    if (!target) return
    let current = true
    const timer = setTimeout(() => {
      api<Preview>('POST', `/threads/${id}/preview`, {
        agentId: target.id, ...(retryOf === undefined ? { text } : { retryOf }),
      }).then(
        (value) => { if (current) setPreview(value) },
        (cause) => { if (current) setPreview(cause instanceof ApiError ? cause.message : null) },
      )
    }, 200)
    return () => { current = false; clearTimeout(timer) }
  }, [id, target?.id, target?.configVersion, detail?.turnVersion, detail?.messages.length, text, retryOf])

  if (missing) return <p className="empty">找不到该讨论。</p>
  if (!detail) return <p className="empty">正在读取。</p>

  const change = (work: () => Promise<unknown>) => act(async () => { await work(); await load() })

  // 只按已展示的预览发送，预览与页面内容不同步时等待更新。
  const ready = typeof preview === 'object' && preview !== null && preview.agentId === target?.id &&
    preview.turnVersion === detail.turnVersion && preview.lastSeq === detail.messages.length

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!ready || sending || (retryOf === undefined && !text)) return
    const input = retryOf === undefined ? { text } : { retryOf }
    const key = JSON.stringify([preview.agentId, input])
    if (operation.current.key !== key) operation.current = { key, id: crypto.randomUUID() }
    setSending(true)
    await change(async () => {
      try {
        await api<Turn>('POST', `/threads/${id}/turns`, {
          ...input, operationId: operation.current.id,
          expectedVersion: preview.turnVersion, expectedLastSeq: preview.lastSeq,
          targets: [{ agentId: preview.agentId, configVersion: preview.configVersion }],
        })
      } catch (cause) {
        // 服务明确拒绝了，刷新到最新状态让用户确认后再发。
        if (cause instanceof ApiError) await load()
        throw cause
      }
      operation.current = { key: '', id: '' }
      if (retryOf === undefined) clearSentDraft(id, draft)
      else setRetryId('')
    })
    setSending(false)
  }
  const nameOf = (agentId: string) => state.agents.find((agent) => agent.id === agentId)?.name ?? '成员'

  return (
    <article>
      <h2>{detail.title}</h2>
      <Background key={id} detail={detail} active={active} change={change} />
      <section aria-label="成员">
        <h3>成员</h3>
        <ul className="chips">
          {members.map((agent) => (
            <li key={agent.id}>
              <a href={`#member/${agent.id}`}>{agent.name}</a>
              <button aria-label={`移出 ${agent.name}`} onClick={() => change(() => api('DELETE', `/threads/${id}/members/${agent.id}`))}>移出</button>
            </li>
          ))}
        </ul>
        <Invite detail={detail} state={state} change={change} />
        {active && <p className="hint">现在增减成员，会使正在生成的回答作废。</p>}
      </section>

      <section aria-label="消息" className="messages">
        {detail.messages.map((message) => (
          <div key={message.id} className={message.agentId ? 'message' : 'message mine'}>
            <strong>{message.agentId ? nameOf(message.agentId) : '我'}</strong>
            <p>{message.text}</p>
          </div>
        ))}
        {active && (
          <p role="status" className="status">
            {nameOf(turn.targetId)}正在回答
            <button onClick={() => change(() => api('POST', `/turns/${turn.id}/stop`))}>停止</button>
          </p>
        )}
        {unanswered && (
          <p role="status" className="status">
            {REASONS[turn.reason ?? ''] ?? '这次回答没有完成。'}
            {retryOf === undefined && members.length > 0 && <button onClick={() => setRetryId(turn.id)}>重新发送上一个问题</button>}
          </p>
        )}
      </section>

      {members.length === 0 ? <p className="hint">先邀请一位成员，再开始提问。</p> : (
        <form className="stack composer" onSubmit={submit}>
          {members.length > 1 && (
            <fieldset>
              <legend>请谁回答</legend>
              {members.map((agent) => (
                <label key={agent.id}>
                  <input type="radio" name="target" checked={target?.id === agent.id} onChange={() => setChosen(agent.id)} />{agent.name}
                </label>
              ))}
            </fieldset>
          )}
          {retryOf === undefined ? (
            <textarea aria-label="问题" rows={3} maxLength={20000} value={draft.text} onChange={(event) => setDraft(id, event.target.value)}
              placeholder={active ? '补充要求。发送后，正在生成的回答会作废' : '写下问题'} />
          ) : (
            <div aria-label="重新发送的问题" className="message mine">
              <strong>重新发送</strong>
              <p>{detail.messages.find((message) => message.id === turn?.questionId)?.text}</p>
            </div>
          )}
          {typeof preview === 'string' && <p className="error">{preview}</p>}
          {ready && (
            <p className="hint">
              将发给{nameOf(preview.agentId)}（{preview.provider}，{preview.model}），带入
              {preview.hasBackground ? '固定背景、' : ''}此前 {preview.historyCount} 条消息
              {preview.omittedCount > 0 && `，最早的 ${preview.omittedCount} 条因过长未带入`}。
              目前是模拟模型，内容不会发给任何模型供应商。
            </p>
          )}
          <div className="row">
            {retryOf === undefined ? (
              <>
                <button className="primary" disabled={!text || !ready || sending}>发送</button>
                <span className="hint">测试时可在问题里写 [延迟 8] 或 [失败]。</span>
              </>
            ) : (
              <>
                <button className="primary" disabled={!ready || sending}>确认重新发送</button>
                <button type="button" onClick={() => setRetryId('')}>取消</button>
              </>
            )}
          </div>
        </form>
      )}
    </article>
  )
}

type Change = (work: () => Promise<unknown>) => Promise<boolean>

function Background({ detail, active, change }: { detail: ThreadDetail; active: boolean; change: Change }) {
  const [draft, setDraft] = useState<{ text: string; base: string; version: number } | null>(null)
  if (!draft) {
    return (
      <section aria-label="固定背景">
        <h3>固定背景 <button onClick={() => setDraft({ text: detail.background, base: detail.background, version: detail.turnVersion })}>编辑</button></h3>
        <p className="background">{detail.background || '尚未填写。每次提问都会带上这里的内容。'}</p>
      </section>
    )
  }
  // 版本也会因提问等操作递增。只要背景原文没变，就用最新版本保存，不算冲突。
  const version = detail.background === draft.base ? detail.turnVersion : draft.version
  const save = async () => {
    if (await change(() => api('PATCH', `/threads/${detail.id}`, { background: draft.text, expectedVersion: version }))) {
      // 保存期间又有编辑时继续编辑，以刚保存的内容为基准。
      setDraft((current) => (current === draft ? null : current && { ...current, base: draft.text }))
    }
  }
  return (
    <section aria-label="固定背景" className="stack">
      <h3>固定背景</h3>
      <textarea aria-label="固定背景内容" rows={5} maxLength={20000} value={draft.text} onChange={(event) => setDraft({ ...draft, text: event.target.value })} />
      {active && <p className="hint">保存修改会使正在生成的回答作废。</p>}
      <div className="row"><button onClick={save}>保存</button><button onClick={() => setDraft(null)}>取消</button></div>
    </section>
  )
}

function Invite({ detail, state, change }: { detail: ThreadDetail; state: State; change: Change }) {
  const others = state.agents.filter((agent) => !detail.members.some((member) => member.id === agent.id))
  const invite = (body: object) => change(() => api('POST', `/threads/${detail.id}/members`, body))
  return (
    <div className="invite">
      <button onClick={() => invite({})}>
        <strong>邀请新成员</strong><small>没有过往参与，自动命名</small>
      </button>
      {others.map((agent) => {
        const past = state.threads.filter((thread) => thread.memberIds.includes(agent.id))
        return (
          <button key={agent.id} onClick={() => invite({ agentId: agent.id })}>
            <strong>邀请{agent.name}</strong>
            <small>{agent.intro || (past[0] ? `参与过「${past[0].title}」` : '目前没有参与讨论')}</small>
          </button>
        )
      })}
    </div>
  )
}
