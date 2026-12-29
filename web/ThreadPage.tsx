import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { api, ApiError, LoginExpired, type Act, type Preview, type State, type ThreadDetail, type Turn } from './api.ts'
import { Consent } from './consent.tsx'
import { clearSentDraft, setDraft, useDraft } from './drafts.ts'
import { DeleteThread, ExperienceEditor, ProvidedList, scopeLabel } from './experiences.tsx'

const REASONS: Record<string, string> = {
  user_stopped: '已停止，未发布回答。',
  background_changed: '固定背景已修改，这次回答作废。',
  members_changed: '讨论成员有变动，这次回答作废。',
  agent_changed: '该成员的工作说明或模型已修改，这次回答作废。',
  experience_changed: '带入的经验已改动或删除，这次回答作废。',
  thread_archived: '讨论曾被归档，这次回答作废。',
  outdated: '讨论内容已变动，这次回答作废。',
  server_restarted: '服务重启，这次回答中断。',
  timeout: '等待模型超时。',
  provider_error: '模型服务返回错误。',
  provider_auth: '模型服务不接受当前密钥，需检查服务器上的配置。',
  provider_balance: '模型服务账户余额不足，充值后可重新发送。',
  provider_busy: '模型服务繁忙，请稍后重新发送。',
  provider_unreachable: '与模型服务的连接失败或中断。',
  content_filtered: '模型服务的内容审核拦下了这次回答。',
  empty_reply: '模型返回了空内容。',
}

export function ThreadPage({ id, messageId, state, act }: {
  id: string; /** 从经验回到来源时要定位的消息。 */ messageId?: string; state: State; act: Act
}) {
  const [detail, setDetail] = useState<ThreadDetail | null>(null)
  const [missing, setMissing] = useState(false)
  const draft = useDraft(id)
  /** 正在确认重发的那一轮。 */
  const [retryId, setRetryId] = useState('')
  const [chosen, setChosen] = useState('')
  const [sending, setSending] = useState(false)
  /** key 记录预览依据的输入，只有与页面现状一致时才能发送。 */
  const [previewAttempt, setPreviewAttempt] = useState(0)
  const [previewed, setPreviewed] = useState<{ key: string; value: Preview | string } | null>(null)
  /** 本次取消带入的经验。只对当前选中的成员有效，发送后清空。 */
  const [exclusion, setExclusion] = useState<{ agentId: string; ids: readonly string[] }>({ agentId: '', ids: [] })
  /** 正在把哪条消息保存为经验。 */
  const [savingFrom, setSavingFrom] = useState('')
  const [deleting, setDeleting] = useState(false)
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

  const loaded = detail !== null
  useEffect(() => {
    if (loaded && messageId) document.getElementById(messageId)?.scrollIntoView({ block: 'center' })
  }, [loaded, messageId])

  const excluded = exclusion.agentId === target?.id ? exclusion.ids : []
  const applicable = state.experiences.filter((item) => item.enabled === 1 && (item.ownerId === null || item.ownerId === target?.id))
  const previewKey = JSON.stringify([
    target?.id, target?.configVersion, detail?.turnVersion, detail?.messages.length, text, retryOf,
    excluded, applicable.map((item) => [item.id, item.version]),
  ])

  useEffect(() => {
    if (!target) return
    let current = true
    let timer = setTimeout(() => {
      api<Preview>('POST', `/threads/${id}/preview`, {
        agentId: target.id, excluded: excluded.map((item) => ({ id: item })), ...(retryOf === undefined ? { text } : { retryOf }),
      }).then(
        (value) => { if (current) setPreviewed({ key: previewKey, value }) },
        (cause) => {
          if (!current) return
          // 内容本身有问题时显示原因；登录过期、断线或服务暂不可用时稍后自动重试，恢复后即可发送。
          if (cause instanceof ApiError && cause.status < 500 && !(cause instanceof LoginExpired)) {
            return setPreviewed({ key: previewKey, value: cause.message })
          }
          setPreviewed(null)
          timer = setTimeout(() => setPreviewAttempt((attempt) => attempt + 1), 1000)
        },
      )
    }, 200)
    return () => { current = false; clearTimeout(timer) }
  }, [id, previewKey, previewAttempt])

  if (missing) return <p className="empty">找不到该讨论。</p>
  if (!detail) return <p className="empty">正在读取。</p>

  const change = (work: () => Promise<unknown>) => act(async () => { await work(); await load() })

  // 只按已展示的预览发送，预览与页面内容不同步时等待更新。
  const preview = previewed?.key === previewKey ? previewed.value : null
  const ready = typeof preview === 'object' && preview !== null && preview.problem === null && preview.disclosure === null &&
    preview.turnVersion === detail.turnVersion && preview.lastSeq === detail.messages.length &&
    // 服务端可能已有页面还没显示的经验，等清单一致再允许发送。
    sameItems(preview.experiences, applicable)
  const problem = typeof preview === 'string' ? preview : preview?.problem
  const archived = detail.archivedAt !== null

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!ready || sending || (retryOf === undefined && !text)) return
    const input = retryOf === undefined ? { text } : { retryOf }
    const experiences = preview.experiences.filter((item) => item.selected).map(({ id: item, version }) => ({ id: item, version }))
    const key = JSON.stringify([preview.agentId, input, experiences])
    if (operation.current.key !== key) operation.current = { key, id: crypto.randomUUID() }
    setSending(true)
    await change(async () => {
      try {
        await api<Turn>('POST', `/threads/${id}/turns`, {
          ...input, operationId: operation.current.id,
          expectedVersion: preview.turnVersion, expectedLastSeq: preview.lastSeq,
          targets: [{ agentId: preview.agentId, configVersion: preview.configVersion }],
          experiences,
        })
      } catch (cause) {
        // 服务明确拒绝了，刷新到最新状态让用户确认后再发。
        if (cause instanceof ApiError) await load()
        throw cause
      }
      operation.current = { key: '', id: '' }
      setExclusion({ agentId: '', ids: [] })
      if (retryOf === undefined) clearSentDraft(id, draft)
      else setRetryId('')
    })
    setSending(false)
  }

  return (
    <article>
      <h2>{detail.title}</h2>
      <div className="row small">
        <button onClick={() => change(() => api('POST', `/threads/${id}/archive`, { archived: !archived }))}>{archived ? '恢复讨论' : '归档'}</button>
        <button onClick={() => setDeleting(true)}>删除讨论</button>
        {archived && <span className="hint">已归档，恢复后才能继续提问。</span>}
        {active && <span className="hint">归档会使正在生成的回答作废。</span>}
      </div>
      {deleting && <DeleteThread threadId={id} state={state} act={act} onClose={() => setDeleting(false)} />}
      <Background key={id} detail={detail} active={active} change={change} />
      <section aria-label="成员">
        <h3>成员</h3>
        <ul className="chips">
          {members.map((agent) => (
            <li key={agent.id}>
              <a href={`#member/${agent.id}`}>{agent.name}</a>
              {!archived && <button aria-label={`移出 ${agent.name}`} onClick={() => change(() => api('DELETE', `/threads/${id}/members/${agent.id}`))}>移出</button>}
            </li>
          ))}
        </ul>
        {!archived && <Invite detail={detail} state={state} change={change} />}
        {active && <p className="hint">现在增减成员，会使正在生成的回答作废。</p>}
      </section>

      <section aria-label="消息" className="messages">
        {detail.messages.map((message) => (
          <div key={message.id} id={message.id} className={`message${message.agentId ? '' : ' mine'}${message.id === messageId ? ' found' : ''}`}>
            <strong>{message.author ?? '我'}</strong>
            <p>{message.text}</p>
            {message.provided && <ProvidedList items={message.provided} />}
            {savingFrom === message.id ? (
              <ExperienceEditor state={state} act={act} text={message.text} sourceMessageId={message.id}
                suggestedAgentId={message.agentId ?? (members.length === 1 ? members[0]!.id : '')} onClose={() => setSavingFrom('')} />
            ) : (
              <div className="row small">
                <button onClick={() => setSavingFrom(message.id)}>保存经验</button>
                {state.experiences.some((item) => item.sourceMessageId === message.id) && <span className="hint">已从这条消息保存过经验</span>}
              </div>
            )}
          </div>
        ))}
        {active && (
          <p role="status" className="status">
            {turn.targetName}正在回答
            <button onClick={() => change(() => api('POST', `/turns/${turn.id}/stop`))}>停止</button>
          </p>
        )}
        {unanswered && (
          <p role="status" className="status">
            {REASONS[turn.reason ?? ''] ?? '这次回答没有完成。'}
            {retryOf === undefined && members.length > 0 && !archived && <button onClick={() => setRetryId(turn.id)}>重新发送上一个问题</button>}
          </p>
        )}
        {turn && turn.status !== 'done' && <ProvidedList items={turn.provided} />}
      </section>

      {archived ? null : members.length === 0 ? <p className="hint">先邀请一位成员，再开始提问。</p> : (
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
          {target && <CarryIn state={state} items={applicable} excluded={excluded} disabled={sending}
            preview={typeof preview === 'object' ? preview : null} onChange={(ids) => setExclusion({ agentId: target.id, ids })} />}
          {problem && <p className="error">{problem}</p>}
          {typeof preview === 'object' && preview?.disclosure && (
            <Consent provider={preview.provider} disclosure={preview.disclosure} act={act} onAgreed={() => setPreviewAttempt((attempt) => attempt + 1)} />
          )}
          {ready && (
            <p className="hint">
              将发给{target?.name}（{preview.provider}，{preview.model}），带入
              {preview.hasBackground ? '固定背景、' : ''}此前 {preview.historyCount} 条消息、{preview.experiences.filter((item) => item.selected).length} 条经验
              {preview.omittedCount > 0 && `，最早的 ${preview.omittedCount} 条因过长未带入`}。
              {!preview.external && '这是模拟模型，内容不会发给任何模型供应商。'}
              {!preview.external && state.models.some((item) => item.disclosure) && <a href={`#member/${preview.agentId}`}>改用真实模型</a>}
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

type Change = Act

const sameItems = (a: State['experiences'], b: State['experiences']) =>
  a.length === b.length && a.every((item, index) => item.id === b[index]!.id && item.version === b[index]!.version)

/** 本次带入的经验。默认全部带入，可以逐条取消或全部清空。 */
function CarryIn({ state, items, excluded, preview, disabled, onChange }: {
  state: State; items: State['experiences']; excluded: readonly string[]; preview: Preview | null
  disabled: boolean; onChange: (ids: readonly string[]) => void
}) {
  if (items.length === 0) return <p className="hint">没有可带入的经验。</p>
  const selected = items.filter((item) => !excluded.includes(item.id)).length
  return (
    <fieldset className="stack carry" disabled={disabled}>
      <legend>
        本次带入的经验：{selected} / {items.length} 条
        {preview && `，约 ${preview.experienceTokens} / ${preview.experienceBudget} token`}
      </legend>
      {items.map((item) => (
        <label key={item.id}>
          <input type="checkbox" checked={!excluded.includes(item.id)}
            onChange={(event) => onChange(event.target.checked ? excluded.filter((id) => id !== item.id) : [...excluded, item.id])} />
          <span><strong>{scopeLabel(state, item)}</strong>：<span className="text">{item.text}</span>{item.condition && <small>适用：{item.condition}</small>}</span>
        </label>
      ))}
      <div className="row small">
        {selected > 0
          ? <button type="button" onClick={() => onChange(items.map((item) => item.id))}>这次都不带</button>
          : <button type="button" onClick={() => onChange([])}>全部带入</button>}
        <span className="hint">只影响这一次。当前讨论里的消息仍会带入。</span>
      </div>
    </fieldset>
  )
}

function Background({ detail, active, change }: { detail: ThreadDetail; active: boolean; change: Change }) {
  const [draft, setDraft] = useState<{ text: string; base: string; version: number } | null>(null)
  if (!draft) {
    return (
      <section aria-label="固定背景">
        <h3>固定背景 {detail.archivedAt === null && <button onClick={() => setDraft({ text: detail.background, base: detail.background, version: detail.turnVersion })}>编辑</button>}</h3>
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
  const newcomer = (
    <button onClick={() => invite({})}>
      <strong>邀请新成员</strong><small>没有个人经验，自动命名</small>
    </button>
  )
  return (
    <div className="invite">
      {detail.newFirst && newcomer}
      {others.map((agent) => {
        const past = state.threads.filter((thread) => thread.memberIds.includes(agent.id))
        return (
          <button key={agent.id} onClick={() => invite({ agentId: agent.id })}>
            <strong>邀请{agent.name}</strong>
            {agent.intro && <small>{agent.intro}</small>}
            <small>{past[0] ? `参与过「${past[0].title}」` : '目前没有参与讨论'}</small>
            <small>个人经验 {state.experiences.filter((item) => item.ownerId === agent.id && item.enabled === 1).length} 条</small>
          </button>
        )
      })}
      {!detail.newFirst && newcomer}
    </div>
  )
}
