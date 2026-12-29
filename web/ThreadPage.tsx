import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'
import { api, ApiError, LoginExpired, type Act, type Preview, type State, type ThreadDetail, type Turn } from './api.ts'
import { Consent } from './consent.tsx'
import { clearSentDraft, setDraft, useDraft } from './drafts.ts'
import { DeleteThread, ExperienceEditor, ProvidedList, scopeLabel } from './experiences.tsx'
import { hasMouse, Menu, PageBar, Reply } from './ui.tsx'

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
  const [previewAttempt, setPreviewAttempt] = useState(0)
  /** key 记录预览依据的输入，只有与页面现状一致时才能发送。context 是其中除问题正文以外的部分。 */
  const [previewed, setPreviewed] = useState<{ key: string; context: string; value: Preview | string } | null>(null)
  /** 点发送时预览还没跟上正文。记下当时展示的说明，新预览与它一致才发出。 */
  const [queued, setQueued] = useState<{ key: string; summary: string } | null>(null)
  const [changed, setChanged] = useState(false)
  /** 本次取消带入的经验。只对当前选中的成员有效，发送后清空。 */
  const [exclusion, setExclusion] = useState<{ agentId: string; ids: readonly string[] }>({ agentId: '', ids: [] })
  /** 正在把哪条消息保存为经验。 */
  const [savingFrom, setSavingFrom] = useState('')
  const [deleting, setDeleting] = useState(false)
  const [inviting, setInviting] = useState(false)
  const [editingBackground, setEditingBackground] = useState(false)
  const questionBox = useRef<HTMLTextAreaElement>(null)
  const composer = useRef<HTMLFormElement>(null)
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

  // 打开讨论时看到最新一条。之后有新消息时，正在看末尾就跟过去，正在翻旧消息则只提示。
  const latest = detail?.messages.at(-1)
  const seen = useRef<{ id?: string } | null>(null)
  const nearEnd = useRef(true)
  const [unread, setUnread] = useState(false)
  const showLatest = useCallback((messageId: string) => {
    document.getElementById(messageId)?.scrollIntoView({ block: 'start' })
    setUnread(false)
  }, [])
  useEffect(() => {
    const onScroll = () => {
      nearEnd.current = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 120
      if (nearEnd.current) setUnread(false)
    }
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])
  useLayoutEffect(() => {
    if (!loaded || seen.current?.id === latest?.id && seen.current) return
    const first = seen.current === null
    seen.current = { id: latest?.id }
    if (first && messageId) return
    if (!latest) {
      window.scrollTo(0, 0)
      return
    }
    if (first || nearEnd.current || latest.agentId === null) showLatest(latest.id)
    else setUnread(true)
  }, [loaded, latest?.id, messageId, showLatest])
  // 输入区变高时，正在看末尾的内容不能被它盖住。
  const composing = loaded && detail.members.length > 0 && detail.archivedAt === null
  useEffect(() => {
    if (!composer.current) return
    const observer = new ResizeObserver(() => {
      if (nearEnd.current && composer.current?.classList.contains('docked')) window.scrollTo(0, document.documentElement.scrollHeight)
    })
    observer.observe(composer.current)
    return () => observer.disconnect()
  }, [composing])

  const excluded = exclusion.agentId === target?.id ? exclusion.ids : []
  const applicable = state.experiences.filter((item) => item.enabled === 1 && (item.ownerId === null || item.ownerId === target?.id))
  const previewContext = JSON.stringify([
    target?.id, target?.configVersion, detail?.turnVersion, detail?.messages.length, retryOf,
    excluded, applicable.map((item) => [item.id, item.version]),
  ])
  const previewKey = JSON.stringify([previewContext, text])

  useEffect(() => {
    if (!target) return
    let current = true
    let timer = setTimeout(() => {
      api<Preview>('POST', `/threads/${id}/preview`, {
        agentId: target.id, excluded: excluded.map((item) => ({ id: item })), ...(retryOf === undefined ? { text } : { retryOf }),
      }).then(
        (value) => { if (current) setPreviewed({ key: previewKey, context: previewContext, value }) },
        (cause) => {
          if (!current) return
          // 内容本身有问题时显示原因；登录过期、断线或服务暂不可用时稍后自动重试，恢复后即可发送。
          if (cause instanceof ApiError && cause.status < 500 && !(cause instanceof LoginExpired)) {
            return setPreviewed({ key: previewKey, context: previewContext, value: cause.message })
          }
          setPreviewed(null)
          timer = setTimeout(() => setPreviewAttempt((attempt) => attempt + 1), 1000)
        },
      )
    }, 200)
    return () => { current = false; clearTimeout(timer) }
  }, [id, previewKey, previewAttempt])

  // 只按已展示的预览发送，预览与页面内容不同步时等待更新。
  const preview = previewed?.key === previewKey ? previewed.value : null
  const ready = detail !== null && typeof preview === 'object' && preview !== null && preview.problem === null && preview.disclosure === null &&
    preview.turnVersion === detail.turnVersion && preview.lastSeq === detail.messages.length &&
    // 服务端可能已有页面还没显示的经验，等清单一致再允许发送。
    sameItems(preview.experiences, applicable)
  // 只是正文刚改过时，继续显示上一次的说明，避免每打一个字就闪一下。
  const shown = previewed?.context === previewContext ? previewed.value : null
  const shownPreview = typeof shown === 'object' ? shown : null
  const problem = typeof shown === 'string' ? shown : shown?.problem
  const canSend = shownPreview !== null && !problem && shownPreview.disclosure === null && !sending && queued === null && (retryOf !== undefined || text !== '')

  // 正文预览跟上后，把等待中的发送发出去。说明有变化就停下，让用户看过再发。
  useEffect(() => {
    if (!queued) return
    if (queued.key === previewKey && previewed?.key !== previewKey) {
      // 预览失败时不留着等，恢复后由用户重新点。
      if (!previewed) setQueued(null)
      return
    }
    if (queued.key === previewKey && ready && summaryOf(preview) === queued.summary) {
      setQueued(null)
      void send(preview)
      return
    }
    setQueued(null)
    if (queued.key !== previewKey || !problem) setChanged(true)
  }, [queued, previewKey, previewed, ready])
  useEffect(() => setChanged(false), [text, target?.id])

  if (missing) return <p className="empty">找不到该讨论。<a href="#">返回列表</a></p>
  if (!detail) return <p className="empty">正在读取。</p>

  async function change(work: () => Promise<unknown>) {
    return act(async () => { await work(); await load() })
  }
  const archived = detail.archivedAt !== null

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!canSend) return
    setChanged(false)
    if (ready) void send(preview)
    else setQueued({ key: previewKey, summary: summaryOf(shownPreview) })
  }
  /** 有键盘鼠标时回车发送。输入法选词的回车不算。 */
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229 || !hasMouse()) return
    event.preventDefault()
    event.currentTarget.form?.requestSubmit()
  }

  async function send(preview: Preview) {
    if (sending) return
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

  const editing = savingFrom !== '' || deleting || inviting || editingBackground
  const empty = members.length === 0

  return (
    <article className="thread">
      <PageBar title={detail.title}>
        <Menu label="更多">
          <button onClick={() => change(() => api('POST', `/threads/${id}/archive`, { archived: !archived }))}>{archived ? '恢复讨论' : '归档'}</button>
          <button onClick={() => { setDeleting(true); window.scrollTo(0, 0) }}>删除讨论</button>
          {active && <p className="hint">归档或删除会使正在生成的回答作废。</p>}
        </Menu>
      </PageBar>
      {archived && (
        <p className="status">已归档，恢复后才能继续提问。
          <button onClick={() => change(() => api('POST', `/threads/${id}/archive`, { archived: false }))}>恢复讨论</button>
        </p>
      )}
      {deleting && <DeleteThread threadId={id} state={state} act={act} onClose={() => setDeleting(false)} />}
      <div className="setup">
        <section aria-label="成员">
          <Members detail={detail} change={change} active={active}>
            {!archived && !empty && (
              <button aria-expanded={inviting} onClick={() => setInviting(!inviting)}>{inviting ? '收起' : '＋ 邀请成员'}</button>
            )}
          </Members>
          {!archived && (empty || inviting) && (
            <>
              {empty && <p className="lead">先邀请一位成员，再开始提问。</p>}
              <Invite detail={detail} state={state} change={change} onInvited={() => {
                setInviting(false)
                if (hasMouse()) questionBox.current?.focus()
              }} />
              {active && <p className="hint">现在增减成员，会使正在生成的回答作废。</p>}
            </>
          )}
        </section>
        <Background key={id} detail={detail} active={active} change={change} onEditing={setEditingBackground} />
      </div>

      <section aria-label="消息" className="messages">
        {detail.messages.length === 0 && !empty && !archived && <p className="hint">还没有消息。在下面写第一个问题。</p>}
        {detail.messages.map((message) => (
          <div key={message.id} id={message.id} className={`message${message.agentId ? '' : ' mine'}${message.id === messageId ? ' found' : ''}`}>
            <strong>{message.author ?? '我'}</strong>
            {message.agentId ? <Reply text={message.text} /> : <p className="text">{message.text}</p>}
            {message.provided && <ProvidedList items={message.provided} />}
            {savingFrom === message.id ? (
              <ExperienceEditor state={state} act={act} text={message.text} sourceMessageId={message.id}
                suggestedAgentId={message.agentId ?? (members.length === 1 ? members[0]!.id : '')} onClose={() => setSavingFrom('')} />
            ) : (
              <div className="row small">
                <button className="quiet" onClick={() => setSavingFrom(message.id)}>保存经验</button>
                {state.experiences.some((item) => item.sourceMessageId === message.id) && <span className="hint">已从这条消息<a href="#experiences">保存过经验</a></span>}
              </div>
            )}
          </div>
        ))}
        {unanswered && (
          <p role="status" className="status">
            {REASONS[turn.reason ?? ''] ?? '这次回答没有完成。'}
            {retryOf === undefined && members.length > 0 && !archived && <button onClick={() => setRetryId(turn.id)}>重新发送上一个问题</button>}
          </p>
        )}
        {turn && turn.status !== 'done' && <ProvidedList items={turn.provided} />}
      </section>

      {archived || empty ? null : (
        <form ref={composer} className={editing ? 'composer' : 'composer docked'} onSubmit={submit}>
          {unread && latest && <button type="button" className="unread" onClick={() => showLatest(latest.id)}>有新回答，点这里查看</button>}
          {active && (
            <p role="status" className="status working">
              <span className="pulse" aria-hidden="true" />{turn.targetName}正在回答
              <button type="button" onClick={() => change(() => api('POST', `/turns/${turn.id}/stop`))}>停止</button>
            </p>
          )}
          {members.length > 1 && (
            <fieldset className="choices">
              <legend>{target ? '请谁回答' : '请谁回答？先选一位，才能发送'}</legend>
              {members.map((agent) => (
                <label key={agent.id}>
                  <input type="radio" name="target" checked={target?.id === agent.id} onChange={() => setChosen(agent.id)} />{agent.name}
                </label>
              ))}
            </fieldset>
          )}
          {retryOf === undefined ? (
            <div className="ask">
              <textarea ref={questionBox} aria-label="问题" rows={1} maxLength={20000} value={draft.text}
                onChange={(event) => setDraft(id, event.target.value)} onKeyDown={onKeyDown}
                placeholder={active ? '补充要求，会作废当前回答' : hasMouse() ? '写下问题，回车发送，Shift+回车换行' : '写下问题'} />
              <button className="primary" disabled={!canSend}>发送</button>
            </div>
          ) : (
            <>
              <div aria-label="重新发送的问题" className="message mine">
                <strong>重新发送</strong>
                <p className="text">{detail.messages.find((message) => message.id === turn?.questionId)?.text}</p>
              </div>
              <div className="row">
                <button className="primary" disabled={!canSend}>确认重新发送</button>
                <button type="button" onClick={() => setRetryId('')}>取消</button>
              </div>
            </>
          )}
          {problem && <p className="error">{problem}</p>}
          {changed && <p role="alert" className="error">要带入的内容刚有变化，还没有发送。请看过下面的说明再发。</p>}
          {target && <CarryIn state={state} items={applicable} excluded={excluded} disabled={sending || queued !== null}
            preview={shownPreview} onChange={(ids) => setExclusion({ agentId: target.id, ids })} />}
          {shownPreview?.disclosure && (
            <Consent provider={shownPreview.provider} disclosure={shownPreview.disclosure} act={act} onAgreed={() => setPreviewAttempt((attempt) => attempt + 1)} />
          )}
          {shownPreview && !problem && !shownPreview.disclosure && (
            <p className="hint">
              将发给{target?.name}（{shownPreview.provider}，{shownPreview.model}），带入
              {shownPreview.hasBackground ? '固定背景、' : ''}此前 {shownPreview.historyCount} 条消息、{shownPreview.experiences.filter((item) => item.selected).length} 条经验
              {shownPreview.omittedCount > 0 && `，最早的 ${shownPreview.omittedCount} 条因过长未带入`}。
              {!shownPreview.external && '这是模拟模型，内容不会发给任何模型供应商。'}
              {!shownPreview.external && state.models.some((item) => item.disclosure) && <a href={`#member/${shownPreview.agentId}`}>改用真实模型</a>}
            </p>
          )}
        </form>
      )}
    </article>
  )
}

type Change = Act

const sameItems = (a: State['experiences'], b: State['experiences']) =>
  a.length === b.length && a.every((item, index) => item.id === b[index]!.id && item.version === b[index]!.version)

/** 发送前说明里除问题正文以外的内容。 */
const summaryOf = (preview: Preview) => JSON.stringify([
  preview.agentId, preview.configVersion, preview.provider, preview.model, preview.turnVersion, preview.lastSeq,
  preview.hasBackground, preview.historyCount, preview.omittedCount, preview.external, preview.disclosure,
  preview.experiences.map((item) => [item.id, item.version, item.selected]),
])

/** 本次带入的经验。默认全部带入，可以逐条取消或全部清空。 */
function CarryIn({ state, items, excluded, preview, disabled, onChange }: {
  state: State; items: State['experiences']; excluded: readonly string[]; preview: Preview | null
  disabled: boolean; onChange: (ids: readonly string[]) => void
}) {
  // 超出上限时必须取舍，直接展开。
  const over = preview !== null && preview.experienceTokens > preview.experienceBudget
  const [open, setOpen] = useState(false)
  useEffect(() => { if (over) setOpen(true) }, [over])
  if (items.length === 0) return null
  const selected = items.filter((item) => !excluded.includes(item.id)).length
  return (
    <details className="carry" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        本次带入的经验：{selected} / {items.length} 条
        {preview && open && `，约 ${preview.experienceTokens} / ${preview.experienceBudget} token`}
        {!open && '，点开可查看或取消'}
      </summary>
      <fieldset className="stack" disabled={disabled} aria-label="本次带入的经验">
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
    </details>
  )
}

function Members({ detail, active, change, children }: { detail: ThreadDetail; active: boolean; change: Change; children: ReactNode }) {
  /** 正在确认移出的成员。 */
  const [removing, setRemoving] = useState('')
  const agent = detail.members.find((member) => member.id === removing)
  return (
    <>
      <div className="members">
        <h3>成员</h3>
        <ul className="chips">
          {detail.members.map((member) => (
            <li key={member.id}>
              <a href={`#member/${member.id}`}>{member.name}</a>
              {detail.archivedAt === null && <button aria-label={`移出 ${member.name}`} title="移出讨论" onClick={() => setRemoving(member.id)}>×</button>}
            </li>
          ))}
        </ul>
        {children}
      </div>
      {agent && (
        <div className="panel" role="group" aria-label="确认移出成员">
          <p>把{agent.name}移出这个讨论？已有的消息和个人经验会保留，之后可以再邀请。{active && '正在生成的回答会作废。'}</p>
          <div className="row">
            <button onClick={async () => {
              if (await change(() => api('DELETE', `/threads/${detail.id}/members/${agent.id}`))) setRemoving('')
            }}>确认移出</button>
            <button onClick={() => setRemoving('')}>取消</button>
          </div>
        </div>
      )}
    </>
  )
}

function Background({ detail, active, change, onEditing }: {
  detail: ThreadDetail; active: boolean; change: Change; onEditing: (editing: boolean) => void
}) {
  const [draft, setDraft] = useState<{ text: string; base: string; version: number } | null>(null)
  useEffect(() => onEditing(draft !== null), [draft !== null])
  if (!draft) {
    const edit = detail.archivedAt === null && (
      <button onClick={() => setDraft({ text: detail.background, base: detail.background, version: detail.turnVersion })}>{detail.background ? '编辑' : '填写'}</button>
    )
    return (
      <section aria-label="固定背景">
        {detail.background ? (
          <details className="background">
            <summary><h3>固定背景</h3><span className="excerpt">{detail.background}</span></summary>
            <p className="text">{detail.background}</p>
            {edit}
          </details>
        ) : (
          <div className="members"><h3>固定背景</h3><span className="hint">尚未填写。每次提问都会带上这里的内容。</span>{edit}</div>
        )}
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
      <textarea aria-label="固定背景内容" autoFocus rows={5} maxLength={20000} value={draft.text} onChange={(event) => setDraft({ ...draft, text: event.target.value })} />
      {active && <p className="hint">保存修改会使正在生成的回答作废。</p>}
      <div className="row"><button className="primary" onClick={save}>保存</button><button onClick={() => setDraft(null)}>取消</button></div>
    </section>
  )
}

function Invite({ detail, state, change, onInvited }: {
  detail: ThreadDetail; state: State; change: Change; onInvited: () => void
}) {
  // 等待结果时不能再点，避免连点两下多出一位新成员。
  const [waiting, setWaiting] = useState(false)
  const others = state.agents.filter((agent) => !detail.members.some((member) => member.id === agent.id))
  const invite = async (body: object) => {
    if (waiting) return
    setWaiting(true)
    const done = await change(() => api('POST', `/threads/${detail.id}/members`, body))
    setWaiting(false)
    if (done) onInvited()
  }
  const newcomer = (
    <button disabled={waiting} onClick={() => invite({})}>
      <strong>邀请新成员</strong><small>没有个人经验，自动命名</small>
    </button>
  )
  return (
    <div className="invite">
      {detail.newFirst && newcomer}
      {others.map((agent) => {
        const past = state.threads.filter((thread) => thread.memberIds.includes(agent.id))
        return (
          <button key={agent.id} disabled={waiting} onClick={() => invite({ agentId: agent.id })}>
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
