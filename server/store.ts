import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { next } from '../core/controller.ts'
import { buildRequest, type ModelRequest } from '../core/request.ts'
import { SIMULATED_MODELS, estimateTokens, type ModelProfile, type ModelResult, type ProviderFailure, type Usage } from './provider.ts'

/** 单次请求的输入上限（估算 token）。固定背景、工作说明和当前问题优先，余量给最近的消息。 */
export const INPUT_BUDGET = 8000
/** 一次带入的经验合计上限（估算 token）。超出时由用户取舍，不自动截断。 */
export const EXPERIENCE_BUDGET = 2000

export class AppError extends Error {
  readonly status: number
  readonly code: string
  readonly details: Record<string, unknown>
  constructor(status: number, code: string, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.status = status
    this.code = code
    this.details = details
  }
}

export type Agent = {
  id: string; name: string; intro: string; instructions: string
  modelId: string; version: number; configVersion: number
}
export type Thread = { id: string; title: string; background: string; turnVersion: number; archivedAt: number | null }
export type Experience = {
  id: string; text: string; condition: string
  /** 空表示所有成员。 */
  ownerId: string | null
  sourceThreadId: string | null; sourceMessageId: string | null; sourceDeleted: number
  enabled: number; version: number
}
/** 用户看到并确认过的那一版经验。 */
export type ExperienceRef = { id: string; version: number }
/** 某次请求实际提供的经验。正文只在经验仍是当时那一版时给出。 */
export type Provided = { id: string; shared: boolean; state: 'same' | 'changed' | 'deleted'; text: string | null }
type StoredRef = ExperienceRef & { shared: boolean }
export type Message = { id: string; seq: number; agentId: string | null; text: string; createdAt: number }
export type TurnStatus = 'active' | 'done' | 'failed' | 'stopped' | 'superseded' | 'interrupted'
export type Turn = {
  id: string; threadId: string; version: number; targetId: string; targetName: string; questionId: string
  status: TurnStatus; reason: string | null; provider: string; model: string
}
export type TurnRequest = {
  operationId: string
  expectedVersion: number
  /** 预览时讨论里最后一条消息的序号。发布回答不改变讨论版本，要靠它发现预览后多出的消息。 */
  expectedLastSeq: number
  targets: { agentId: string; configVersion: number }[]
  /** 用户确认带入的经验，可以为空。只提供这些，不会补入之后新增的。 */
  experiences: ExperienceRef[]
  /** 新问题的正文。重新发送时省略，改传 retryOf。 */
  text?: string
  retryOf?: string
}
export type PublishOutcome = 'published' | 'duplicate' | 'stale'

const AGENT = 'id, name, intro, instructions, model_id AS modelId, version, config_version AS configVersion'
const THREAD = 'id, title, background, turn_version AS turnVersion, archived_at AS archivedAt'
const EXPERIENCE = `id, text, condition, owner_id AS ownerId, source_thread_id AS sourceThreadId,
  source_message_id AS sourceMessageId, source_deleted AS sourceDeleted, enabled, version`
const MESSAGE = 'id, seq, agent_id AS agentId, text, created_at AS createdAt'
const TURN = `SELECT t.id, t.thread_id AS threadId, t.version, t.target_id AS targetId, a.name AS targetName, t.question_id AS questionId,
  t.status, t.reason, r.provider, r.model FROM turns t JOIN runs r ON r.turn_id = t.id AND r.step = 1
  JOIN agents a ON a.id = t.target_id`

type RunRow = {
  id: string; status: string; agentId: string; configVersion: number; model: string
  turnId: string; threadId: string; turnVersion: number; turnStatus: string
  questionId: string; historyIds: string; experiences: string; replies: number
}

export class Store {
  readonly #db: DatabaseSync
  /** 当前可用的模型，第一个是新成员的默认选择。 */
  readonly models: readonly ModelProfile[]
  constructor(db: DatabaseSync, models: readonly ModelProfile[] = SIMULATED_MODELS) {
    this.#db = db
    this.models = models
  }

  #all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.#db.prepare(sql).all(...params) as T[]
  }
  #get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.#db.prepare(sql).get(...params) as T | undefined
  }
  #run(sql: string, ...params: SQLInputValue[]): void {
    this.#db.prepare(sql).run(...params)
  }
  /** 写事务。全部同步执行，不会跨越网络调用持锁。 */
  #tx<T>(work: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      this.#db.exec('COMMIT')
      return result
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }

  // ---- 成员 ----

  listAgents(): Agent[] {
    return this.#all(`SELECT ${AGENT} FROM agents WHERE deleted_at IS NULL ORDER BY created_at, rowid`)
  }

  agent(id: string): Agent {
    const agent = this.#get<Agent>(`SELECT ${AGENT} FROM agents WHERE id = ? AND deleted_at IS NULL`, id)
    if (!agent) throw new AppError(404, 'agent_not_found', '找不到该成员')
    return agent
  }

  createAgent(input: { name?: string; intro?: string; instructions?: string; modelId?: string } = {}): Agent {
    return this.#tx(() => this.#insertAgent(input))
  }

  #insertAgent(input: { name?: string; intro?: string; instructions?: string; modelId?: string }): Agent {
    const id = randomUUID()
    const count = this.#get<{ n: number }>('SELECT count(*) AS n FROM agents')!.n
    this.#run(
      'INSERT INTO agents (id, name, intro, instructions, model_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      id, input.name ?? `成员 ${count + 1}`, input.intro ?? '', input.instructions ?? '',
      this.#model(input.modelId ?? this.models[0]!.id).id, Date.now(),
    )
    return this.agent(id)
  }

  updateAgent(id: string, input: {
    expectedVersion: number; name?: string; intro?: string; instructions?: string; modelId?: string
  }): Agent {
    return this.#tx(() => {
      const old = this.agent(id)
      if (old.version !== input.expectedVersion) {
        throw new AppError(409, 'version_conflict', '成员资料已被改动，请刷新后再编辑', { currentVersion: old.version })
      }
      const instructions = input.instructions ?? old.instructions
      // 原来的模型可能已停用，此时仍可只改其他资料。
      const modelId = input.modelId === undefined || input.modelId === old.modelId ? old.modelId : this.#model(input.modelId).id
      const configChanged = instructions !== old.instructions || modelId !== old.modelId
      this.#run(
        `UPDATE agents SET name = ?, intro = ?, instructions = ?, model_id = ?,
         version = version + 1, config_version = config_version + ? WHERE id = ?`,
        input.name ?? old.name, input.intro ?? old.intro, instructions, modelId, configChanged ? 1 : 0, id,
      )
      if (configChanged) {
        const active = this.#all<{ threadId: string }>(
          `SELECT thread_id AS threadId FROM turns WHERE status = 'active' AND target_id = ?`, id,
        )
        for (const { threadId } of active) this.#advance(threadId, 'superseded', 'agent_changed')
      }
      return this.agent(id)
    })
  }

  /**
   * 删除成员和其个人经验。共享经验与已发布的消息保留，消息仍署原名。
   * confirmed 是用户在确认时看到的个人经验，与现状不符则拒绝。
   */
  deleteAgent(id: string, confirmed: ExperienceRef[]): void {
    this.#tx(() => {
      this.agent(id)
      this.#checkConfirmed(this.#all(`SELECT ${EXPERIENCE} FROM experiences WHERE owner_id = ?`, id), confirmed)
      const joined = this.#all<{ threadId: string }>('SELECT thread_id AS threadId FROM memberships WHERE agent_id = ?', id)
      this.#run('DELETE FROM memberships WHERE agent_id = ?', id)
      for (const { threadId } of joined) this.#advance(threadId, 'superseded', 'members_changed')
      this.#run('DELETE FROM experiences WHERE owner_id = ?', id)
      this.#run(`UPDATE agents SET deleted_at = ?, intro = '', instructions = '' WHERE id = ?`, Date.now(), id)
    })
    this.#purge()
  }

  // ---- 经验 ----

  listExperiences(): Experience[] {
    return this.#all(`SELECT ${EXPERIENCE} FROM experiences ORDER BY owner_id IS NOT NULL, created_at, rowid`)
  }

  experience(id: string): Experience {
    const experience = this.#get<Experience>(`SELECT ${EXPERIENCE} FROM experiences WHERE id = ?`, id)
    if (!experience) throw new AppError(404, 'experience_not_found', '这条经验已被删除')
    return experience
  }

  createExperience(input: { text: string; condition?: string; ownerId: string | null; sourceMessageId?: string }): Experience {
    return this.#tx(() => {
      const condition = input.condition ?? ''
      this.#checkExperience(input.text, condition, input.ownerId)
      let threadId: string | null = null
      if (input.sourceMessageId !== undefined) {
        const source = this.#get<{ threadId: string }>('SELECT thread_id AS threadId FROM messages WHERE id = ?', input.sourceMessageId)
        if (!source) throw new AppError(404, 'source_not_found', '来源消息已被删除')
        threadId = source.threadId
      }
      const id = randomUUID()
      this.#run(
        `INSERT INTO experiences (id, text, condition, owner_id, source_thread_id, source_message_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        id, input.text, condition, input.ownerId, threadId, input.sourceMessageId ?? null, Date.now(),
      )
      this.#record('experience_saved', threadId, input.ownerId, { shared: input.ownerId === null })
      return this.experience(id)
    })
  }

  updateExperience(id: string, input: {
    expectedVersion: number; text?: string; condition?: string; ownerId?: string | null; enabled?: boolean
  }): Experience {
    return this.#tx(() => {
      const old = this.experience(id)
      this.#checkExperienceVersion(old, input.expectedVersion)
      const text = input.text ?? old.text
      const condition = input.condition ?? old.condition
      const ownerId = input.ownerId === undefined ? old.ownerId : input.ownerId
      const enabled = input.enabled === undefined ? old.enabled : Number(input.enabled)
      if (text === old.text && condition === old.condition && ownerId === old.ownerId && enabled === old.enabled) return old
      this.#checkExperience(text, condition, ownerId)
      this.#run(
        'UPDATE experiences SET text = ?, condition = ?, owner_id = ?, enabled = ?, version = version + 1 WHERE id = ?',
        text, condition, ownerId, enabled, id,
      )
      this.#dropOutdatedRuns()
      return this.experience(id)
    })
  }

  deleteExperience(id: string, expectedVersion: number): void {
    this.#tx(() => {
      this.#checkExperienceVersion(this.experience(id), expectedVersion)
      this.#run('DELETE FROM experiences WHERE id = ?', id)
      this.#dropOutdatedRuns()
    })
    this.#purge()
  }

  // ---- 讨论 ----

  listThreads() {
    const members = this.#all<{ threadId: string; agentId: string }>(
      'SELECT thread_id AS threadId, agent_id AS agentId FROM memberships ORDER BY joined_at, rowid',
    )
    return this.#all<{ id: string; title: string; archivedAt: number | null; workingAgentId: string | null }>(
      `SELECT h.id, h.title, h.archived_at AS archivedAt, t.target_id AS workingAgentId FROM threads h
       LEFT JOIN turns t ON t.thread_id = h.id AND t.status = 'active' ORDER BY h.created_at DESC, h.rowid DESC`,
    ).map((thread) => ({
      ...thread,
      memberIds: members.filter((item) => item.threadId === thread.id).map((item) => item.agentId),
    }))
  }

  thread(id: string): Thread {
    const thread = this.#get<Thread>(`SELECT ${THREAD} FROM threads WHERE id = ?`, id)
    if (!thread) throw new AppError(404, 'thread_not_found', '找不到该讨论')
    return thread
  }

  threadDetail(id: string) {
    const thread = this.thread(id)
    const experiences = new Map(this.listExperiences().map((item) => [item.id, item]))
    const provided = (refs: string): Provided[] => (JSON.parse(refs) as StoredRef[]).map((ref) => {
      const now = experiences.get(ref.id)
      const state = !now ? 'deleted' : now.version === ref.version ? 'same' : 'changed'
      return { id: ref.id, shared: ref.shared, state, text: state === 'same' ? experienceText(now!) : null }
    })
    const latestTurn = this.#latestTurn(id)
    const refsOf = (turnId: string) => this.#get<{ experiences: string }>('SELECT experiences FROM turns WHERE id = ?', turnId)!.experiences
    return {
      ...thread,
      newFirst: this.#get<{ value: number }>('SELECT new_first AS value FROM threads WHERE id = ?', id)!.value === 1,
      members: this.#all<Agent>(
        `SELECT ${AGENT} FROM agents JOIN memberships m ON m.agent_id = agents.id
         WHERE m.thread_id = ? ORDER BY m.joined_at, m.rowid`, id,
      ),
      messages: this.#all<Message & { author: string | null; refs: string | null }>(
        `SELECT m.id, m.seq, m.agent_id AS agentId, m.text, m.created_at AS createdAt, a.name AS author, t.experiences AS refs
         FROM messages m LEFT JOIN agents a ON a.id = m.agent_id
         LEFT JOIN runs r ON r.id = m.run_id LEFT JOIN turns t ON t.id = r.turn_id
         WHERE m.thread_id = ? ORDER BY m.seq`, id,
      ).map(({ refs, ...message }) => ({ ...message, provided: refs === null ? null : provided(refs) })),
      latestTurn: latestTurn ? { ...latestTurn, provided: provided(refsOf(latestTurn.id)) } : null,
    }
  }

  createThread(input: { title: string; background?: string }): Thread {
    const id = randomUUID()
    this.#run('INSERT INTO threads (id, title, background, created_at, new_first) VALUES (?, ?, ?, ?, (SELECT count(*) % 2 = 0 FROM threads))',
      id, input.title, input.background ?? '', Date.now())
    return this.thread(id)
  }

  updateBackground(id: string, input: { expectedVersion: number; background: string }): Thread {
    return this.#tx(() => {
      const thread = this.#openThread(id)
      this.#checkVersion(thread, input.expectedVersion)
      if (input.background !== thread.background) {
        this.#run('UPDATE threads SET background = ? WHERE id = ?', input.background, id)
        this.#advance(id, 'superseded', 'background_changed')
      }
      return this.thread(id)
    })
  }

  /** 归档只是收起讨论，内容和经验都保留。归档期间只读。 */
  setArchived(id: string, archived: boolean): Thread {
    return this.#tx(() => {
      if ((this.thread(id).archivedAt !== null) !== archived) {
        this.#run('UPDATE threads SET archived_at = ? WHERE id = ?', archived ? Date.now() : null, id)
        this.#advance(id, 'superseded', 'thread_archived')
      }
      return this.thread(id)
    })
  }

  /**
   * 删除讨论。派生经验默认一并删除，标了 keep 的断开来源后保留。
   * confirmed 须与现有派生经验完全一致，否则要求重新确认。
   */
  deleteThread(id: string, confirmed: (ExperienceRef & { keep: boolean })[]): void {
    this.#tx(() => {
      this.thread(id)
      this.#checkConfirmed(this.#all(`SELECT ${EXPERIENCE} FROM experiences WHERE source_thread_id = ?`, id), confirmed)
      // 消息、轮次和请求互相引用，推迟到提交时检查外键。
      this.#db.exec('PRAGMA defer_foreign_keys = ON')
      for (const { id: experienceId, keep } of confirmed) {
        if (keep) {
          this.#run(
            `UPDATE experiences SET source_thread_id = NULL, source_message_id = NULL, source_deleted = 1,
             version = version + 1 WHERE id = ?`, experienceId,
          )
        } else this.#run('DELETE FROM experiences WHERE id = ?', experienceId)
      }
      this.#run('DELETE FROM runs WHERE turn_id IN (SELECT id FROM turns WHERE thread_id = ?)', id)
      for (const table of ['turns', 'messages', 'memberships']) this.#run(`DELETE FROM ${table} WHERE thread_id = ?`, id)
      this.#run('DELETE FROM threads WHERE id = ?', id)
      this.#dropOutdatedRuns()
    })
    this.#purge()
  }

  /** 邀请已有成员。不传 agentId 时新建一位自动命名的成员并加入。重复邀请无副作用。 */
  invite(threadId: string, agentId?: string): Agent {
    return this.#tx(() => {
      this.#openThread(threadId)
      const agent = agentId === undefined ? this.#insertAgent({}) : this.agent(agentId)
      if (!this.#isMember(threadId, agent.id)) {
        this.#recordInvite(threadId, agent.id, agentId === undefined)
        this.#run('INSERT INTO memberships (thread_id, agent_id, joined_at) VALUES (?, ?, ?)', threadId, agent.id, Date.now())
        this.#advance(threadId, 'superseded', 'members_changed')
      }
      return agent
    })
  }

  removeMember(threadId: string, agentId: string): void {
    this.#tx(() => {
      this.#openThread(threadId)
      if (!this.#isMember(threadId, agentId)) return
      this.#run('DELETE FROM memberships WHERE thread_id = ? AND agent_id = ?', threadId, agentId)
      this.#advance(threadId, 'superseded', 'members_changed')
    })
  }

  // ---- 一轮请求 ----

  /**
   * 发送前的说明：发给谁、带入哪些内容。不调用模型。
   * 适用的经验默认全部带入，excluded 是用户本次取消的。
   */
  preview(threadId: string, input: { agentId: string; text?: string; retryOf?: string; excluded?: string[] }) {
    const thread = this.thread(threadId)
    const agent = this.#member(threadId, input.agentId)
    const question = input.retryOf === undefined
      ? { text: input.text ?? '', seq: Infinity }
      : this.#retryQuestion(threadId, input.retryOf)
    const experiences = this.listExperiences().filter((item) => isAvailable(item, agent.id))
      .map((item) => ({ ...item, tokens: estimateTokens(experienceText(item)), selected: !input.excluded?.includes(item.id) }))
    const { history, omitted, experienceTokens, problem } =
      this.#selectInput(thread, agent, question, experiences.filter((item) => item.selected))
    const { provider, model: name, disclosure } = this.#model(agent.modelId)
    return {
      turnVersion: thread.turnVersion, lastSeq: this.#lastSeq(threadId),
      agentId: agent.id, configVersion: agent.configVersion, provider, model: name,
      /** 内容是否会发到外部。 */
      external: disclosure !== null,
      /** 首次发给该供应商前须由用户确认的说明，已确认则为空。 */
      disclosure: this.#consented(agent) ? null : disclosure,
      hasBackground: thread.background !== '',
      historyCount: history.length, omittedCount: omitted, firstHistoryId: history[0]?.id ?? null,
      experiences, experienceTokens, experienceBudget: EXPERIENCE_BUDGET,
      /** 不能按此发送的原因。经验清单仍会返回，用户可以据此取舍。 */
      problem: problem?.message ?? null,
    }
  }

  createTurn(threadId: string, request: TurnRequest): Turn {
    const [target, ...others] = request.targets
    if (!target || others.length > 0) {
      throw new AppError(422, 'one_target_required', '请指定一位成员来回答')
    }
    if ((request.text === undefined) === (request.retryOf === undefined)) {
      throw new AppError(422, 'question_required', '请填写问题')
    }
    return this.#tx(() => {
      const thread = this.thread(threadId)
      const sent = this.#get<{ id: string; targetId: string; retryOf: string | null; experiences: string; text: string }>(
        `SELECT t.id, t.target_id AS targetId, t.retry_of AS retryOf, t.experiences, m.text FROM turns t
         JOIN messages m ON m.id = t.question_id WHERE t.thread_id = ? AND t.operation_id = ?`,
        threadId, request.operationId,
      )
      if (sent) {
        const same = sent.targetId === target.agentId && sent.retryOf === (request.retryOf ?? null) &&
          (request.text === undefined || request.text === sent.text) &&
          sameRefs(JSON.parse(sent.experiences) as StoredRef[], request.experiences)
        if (!same) throw new AppError(409, 'operation_reused', '该操作编号已用于另一次发送')
        return this.turn(sent.id)
      }

      this.#openThread(threadId)
      this.#checkVersion(thread, request.expectedVersion)
      if (this.#lastSeq(threadId) !== request.expectedLastSeq) {
        throw new AppError(409, 'history_changed', '讨论里有新的消息，请确认带入内容后再发送')
      }
      const agent = this.#member(threadId, target.agentId)
      if (agent.configVersion !== target.configVersion) {
        throw new AppError(409, 'agent_changed', '该成员的工作说明或模型已改动，请确认后重新发送')
      }
      if (!this.#consented(agent)) {
        throw new AppError(409, 'consent_required', '请先确认可以把内容发给这家模型供应商')
      }
      const retried = request.retryOf === undefined ? undefined : this.#retryQuestion(threadId, request.retryOf)
      const experiences = this.listExperiences().filter((item) => request.experiences.some((ref) => ref.id === item.id))
      if (!sameRefs(experiences, request.experiences) || !experiences.every((item) => isAvailable(item, agent.id))) {
        throw new AppError(409, 'experience_changed', '带入的经验已有改动，请确认后重新发送')
      }
      const { history, problem } = this.#selectInput(thread, agent, retried ?? { text: request.text!, seq: Infinity }, experiences)
      if (problem) throw problem
      const refs: StoredRef[] = experiences.map((item) => ({ id: item.id, version: item.version, shared: item.ownerId === null }))

      const version = this.#advance(threadId, 'superseded', 'new_message')
      const questionId = retried?.id ?? this.#insertMessage(threadId, request.text!, null, null)
      const id = randomUUID()
      this.#run(
        `INSERT INTO turns (id, thread_id, operation_id, version, target_id, target_config_version,
         question_id, retry_of, history_ids, experiences, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
        id, threadId, request.operationId, version, agent.id, agent.configVersion,
        questionId, request.retryOf ?? null, JSON.stringify(history.map((item) => item.id)), JSON.stringify(refs), Date.now(),
      )
      const shared = refs.filter((ref) => ref.shared).length
      this.#record('sent', threadId, agent.id, {
        turnId: id, retry: retried !== undefined, members: this.#memberCount(threadId), shared, personal: refs.length - shared,
      })
      this.#schedule(id, 'start')
      return this.turn(id)
    })
  }

  turn(id: string): Turn {
    const turn = this.#get<Turn>(`${TURN} WHERE t.id = ?`, id)
    if (!turn) throw new AppError(404, 'turn_not_found', '找不到这次发送')
    return turn
  }

  /** 只停止指定的这一轮。它已经结束时不做任何事，更不会影响后来的新一轮。 */
  stopTurn(id: string): Turn {
    return this.#tx(() => {
      const turn = this.turn(id)
      if (turn.status === 'active') this.#advance(turn.threadId, 'stopped', 'user_stopped')
      return this.turn(id)
    })
  }

  /** 启动时调用。上一个进程留下的在途请求无法确认是否已计费，一律交给用户决定是否重发。 */
  interruptActiveTurns(): number {
    return this.#tx(() => {
      const active = this.#all<{ threadId: string }>(`SELECT thread_id AS threadId FROM turns WHERE status = 'active'`)
      for (const { threadId } of active) this.#advance(threadId, 'interrupted', 'server_restarted')
      return active.length
    })
  }

  // ---- 模型供应商 ----

  /** 记下用户同意把内容发给该供应商。disclosure 是用户看到的说明版本。 */
  consent(provider: string, disclosure: string): void {
    if (!this.models.some((item) => item.provider === provider && item.disclosure?.version === disclosure)) {
      throw new AppError(409, 'disclosure_changed', '供应商说明已更新，请查看后再确认')
    }
    this.#run('INSERT OR IGNORE INTO provider_consents (provider, disclosure, at) VALUES (?, ?, ?)', provider, disclosure, Date.now())
  }

  #consented(agent: Agent): boolean {
    const { provider, disclosure } = this.#model(agent.modelId)
    return disclosure === null ||
      this.#get('SELECT 1 FROM provider_consents WHERE provider = ? AND disclosure = ?', provider, disclosure.version) !== undefined
  }

  #model(id: string): ModelProfile {
    const profile = this.models.find((item) => item.id === id)
    if (!profile) throw new AppError(422, 'unknown_model', '这位成员的模型目前不可用，请到成员页改选')
    return profile
  }

  // ---- 执行 ----

  queuedRuns(): string[] {
    return this.#all<{ id: string }>(`SELECT id FROM runs WHERE status = 'queued' ORDER BY rowid`).map((run) => run.id)
  }

  isRunning(runId: string): boolean {
    return this.#runRow(runId)?.status === 'running'
  }

  /** 领取一个未发送的步骤并预扣次数。提交后才可访问模型。返回 undefined 表示不应再发送。 */
  claim(runId: string): { model: string; request: ModelRequest } | undefined {
    return this.#tx(() => {
      const run = this.#runRow(runId)
      if (run?.status !== 'queued' || this.#dropIfOutdated(run)) return undefined
      this.#run(`UPDATE runs SET status = 'running', started_at = ? WHERE id = ?`, Date.now(), runId)
      this.#run('UPDATE turns SET replies = replies + 1 WHERE id = ?', run.turnId)

      const agent = this.agent(run.agentId)
      const text = (id: string) => this.#get<{ text: string; author: string | null; agentId: string | null }>(
        'SELECT m.text, a.name AS author, m.agent_id AS agentId FROM messages m LEFT JOIN agents a ON a.id = m.agent_id WHERE m.id = ?', id,
      )!
      const request = buildRequest({
        agentName: agent.name,
        instructions: agent.instructions,
        background: this.thread(run.threadId).background,
        experiences: (JSON.parse(run.experiences) as StoredRef[]).map((ref) => experienceText(this.experience(ref.id))),
        messages: (JSON.parse(run.historyIds) as string[]).map(text).map((item) => ({ ...item, own: item.agentId === agent.id })),
        question: text(run.questionId).text,
      })
      return { model: run.model, request }
    })
  }

  /** 提交结果。所有核对与写入在同一事务内，任一不符则丢弃正文。 */
  publish(runId: string, result: ModelResult): PublishOutcome {
    return this.#tx(() => {
      const run = this.#runRow(runId)
      if (run?.status === 'done') return 'duplicate'
      // 回答作废也可能已计费，用量照记。
      if (run) this.#recordUsage(runId, result.usage)
      if (run?.status !== 'running' || this.#dropIfOutdated(run)) return 'stale'
      this.#run(
        `UPDATE runs SET status = 'done', finished_at = ? WHERE id = ?`, Date.now(), runId,
      )
      this.#insertMessage(run.threadId, result.text, run.agentId, runId)
      this.#record('answered', run.threadId, run.agentId, { turnId: run.turnId })
      this.#schedule(run.turnId, 'reply')
      return 'published'
    })
  }

  /** 供应商失败、超时或返回空内容。不自动重试。 */
  fail(runId: string, error: 'timeout' | 'empty_reply' | ProviderFailure, usage: Usage | null = null): void {
    this.#tx(() => {
      const run = this.#runRow(runId)
      if (run) this.#recordUsage(runId, usage)
      if (run?.status !== 'running') return
      this.#run(`UPDATE runs SET status = 'failed', error = ?, finished_at = ? WHERE id = ?`, error, Date.now(), runId)
      this.#run(`UPDATE turns SET status = 'failed', reason = ? WHERE id = ? AND status = 'active'`, error, run.turnId)
    })
  }

  // ---- 内部 ----

  /** 供应商没有给出用量时保持为空，表示未知。 */
  #recordUsage(runId: string, usage: Usage | null): void {
    if (usage) this.#run('UPDATE runs SET input_tokens = ?, output_tokens = ? WHERE id = ?', usage.input, usage.output, runId)
  }

  /**
   * 递增讨论版本，并终止仍在进行的一轮。凡是会让在途回答过期的改动都走这里。
   * 其他讨论不受影响。
   */
  #advance(threadId: string, status: TurnStatus, reason: string): number {
    this.#run(
      `UPDATE runs SET status = 'stale', error = ?, finished_at = ? WHERE status IN ('queued', 'running')
       AND turn_id IN (SELECT id FROM turns WHERE thread_id = ? AND status = 'active')`,
      reason, Date.now(), threadId,
    )
    this.#run(`UPDATE turns SET status = ?, reason = ? WHERE thread_id = ? AND status = 'active'`, status, reason, threadId)
    this.#run('UPDATE threads SET turn_version = turn_version + 1 WHERE id = ?', threadId)
    return this.thread(threadId).turnVersion
  }

  /** 按调度策略登记唯一的下一步，或结束这一轮。 */
  #schedule(turnId: string, last: 'start' | 'reply'): void {
    const turn = this.#get<{ threadId: string; targetId: string; configVersion: number; replies: number }>(
      `SELECT thread_id AS threadId, target_id AS targetId, target_config_version AS configVersion, replies
       FROM turns WHERE id = ?`, turnId,
    )!
    const candidates = this.#all<{ id: string }>('SELECT agent_id AS id FROM memberships WHERE thread_id = ?', turn.threadId)
    const step = next({
      mode: 'answer', candidates: candidates.map((item) => item.id), target: turn.targetId,
      replies: turn.replies, decisions: 0, last: { kind: last },
    })
    if (step.do === 'reply') {
      const { provider, model: name } = this.#model(this.agent(step.agentId).modelId)
      this.#run(
        `INSERT INTO runs (id, turn_id, step, agent_id, config_version, provider, model, status)
         VALUES (?, ?, (SELECT count(*) + 1 FROM runs WHERE turn_id = ?), ?, ?, ?, ?, 'queued')`,
        randomUUID(), turnId, turnId, step.agentId, turn.configVersion, provider, name,
      )
    } else if (step.do === 'wait' && step.reason === 'answered') {
      this.#run(`UPDATE turns SET status = 'done' WHERE id = ?`, turnId)
    } else {
      throw new Error(`未支持的调度结果 ${JSON.stringify(step)}`)
    }
  }

  /** 讨论删除后，它的请求也不存在了。 */
  #runRow(id: string): RunRow | undefined {
    return this.#get<RunRow>(
      `SELECT r.id, r.status, r.agent_id AS agentId, r.config_version AS configVersion, r.model,
       t.id AS turnId, t.thread_id AS threadId, t.version AS turnVersion, t.status AS turnStatus,
       t.question_id AS questionId, t.history_ids AS historyIds, t.experiences, t.replies
       FROM runs r JOIN turns t ON t.id = r.turn_id WHERE r.id = ?`, id,
    )
  }

  /** 核对一次请求的全部依据。已过期时标为失效并返回 true，只动它自己的轮次，不碰替代它的新一轮。 */
  #dropIfOutdated(run: RunRow): boolean {
    const current = run.turnStatus === 'active' &&
      this.thread(run.threadId).turnVersion === run.turnVersion &&
      this.#isMember(run.threadId, run.agentId) &&
      this.agent(run.agentId).configVersion === run.configVersion
    const reason = !current ? 'outdated' : this.#experiencesHold(run) ? undefined : 'experience_changed'
    if (!reason) return false
    this.#run(`UPDATE runs SET status = 'stale', error = ?, finished_at = ? WHERE id = ?`, reason, Date.now(), run.id)
    this.#run(`UPDATE turns SET status = 'superseded', reason = ? WHERE id = ? AND status = 'active'`, reason, run.turnId)
    return true
  }

  #experiencesHold(run: RunRow): boolean {
    return (JSON.parse(run.experiences) as StoredRef[]).every((ref) => {
      const now = this.#get<Experience>(`SELECT ${EXPERIENCE} FROM experiences WHERE id = ?`, ref.id)
      return now !== undefined && now.version === ref.version && isAvailable(now, run.agentId)
    })
  }

  /** 经验改动后立即结束引用它的在途请求，不必等模型返回。是否能发布仍以 publish 的核对为准。 */
  #dropOutdatedRuns(): void {
    for (const { id } of this.#all<{ id: string }>(`SELECT id FROM runs WHERE status IN ('queued', 'running')`)) {
      this.#dropIfOutdated(this.#runRow(id)!)
    }
  }

  #latestTurn(threadId: string): Turn | undefined {
    return this.#get<Turn>(`${TURN} WHERE t.thread_id = ? ORDER BY t.rowid DESC LIMIT 1`, threadId)
  }

  /** 只有最近一次且没有得到回答的发送可以重发，沿用原来的问题，不重复写入消息。 */
  #retryQuestion(threadId: string, turnId: string): Message {
    const latest = this.#latestTurn(threadId)
    if (!latest || latest.id !== turnId || latest.status === 'active' || latest.status === 'done') {
      throw new AppError(409, 'not_retryable', '这次发送已不能重发，请刷新后查看')
    }
    return this.#get<Message>(`SELECT ${MESSAGE} FROM messages WHERE id = ?`, latest.questionId)!
  }

  /** 固定背景、工作说明、问题和选定的经验优先，余量从最近的消息往前取。 */
  #selectInput(thread: Thread, agent: Agent, question: { text: string; seq: number }, experiences: Experience[]) {
    const experienceTokens = experiences.reduce((sum, item) => sum + estimateTokens(experienceText(item)), 0)
    let left = INPUT_BUDGET - estimateTokens(agent.instructions) - estimateTokens(thread.background) -
      estimateTokens(question.text) - experienceTokens
    const problem = experienceTokens > EXPERIENCE_BUDGET
      ? new AppError(422, 'too_many_experiences', '带入的经验超过上限，请取消一部分后再发送')
      : left < 0
        ? new AppError(422, 'input_too_long', '固定背景、工作说明、问题和经验合计过长，请缩短或取消部分经验后再发送')
        : undefined
    const earlier = this.#all<Message>(`SELECT ${MESSAGE} FROM messages WHERE thread_id = ? ORDER BY seq`, thread.id)
      .filter((message) => message.seq < question.seq)
    let start = earlier.length
    while (start > 0) {
      left -= estimateTokens(earlier[start - 1]!.text)
      if (left < 0) break
      start--
    }
    return { history: earlier.slice(start), omitted: start, experienceTokens, problem }
  }

  #insertMessage(threadId: string, text: string, agentId: string | null, runId: string | null): string {
    const id = randomUUID()
    this.#run(
      `INSERT INTO messages (id, thread_id, seq, agent_id, run_id, text, created_at)
       VALUES (?, ?, (SELECT coalesce(max(seq), 0) + 1 FROM messages WHERE thread_id = ?), ?, ?, ?, ?)`,
      id, threadId, threadId, agentId, runId, text, Date.now(),
    )
    return id
  }

  #lastSeq(threadId: string): number {
    return this.#get<{ seq: number }>('SELECT coalesce(max(seq), 0) AS seq FROM messages WHERE thread_id = ?', threadId)!.seq
  }

  #memberCount(threadId: string): number {
    return this.#get<{ n: number }>('SELECT count(*) AS n FROM memberships WHERE thread_id = ?', threadId)!.n
  }

  #isMember(threadId: string, agentId: string): boolean {
    return this.#get('SELECT 1 FROM memberships WHERE thread_id = ? AND agent_id = ?', threadId, agentId) !== undefined
  }

  #member(threadId: string, agentId: string): Agent {
    if (!this.#isMember(threadId, agentId)) throw new AppError(422, 'not_a_member', '该成员不在本讨论中')
    return this.agent(agentId)
  }

  #openThread(id: string): Thread {
    const thread = this.thread(id)
    if (thread.archivedAt !== null) throw new AppError(409, 'thread_archived', '讨论已归档，恢复后才能继续')
    return thread
  }

  #checkExperience(text: string, condition: string, ownerId: string | null): void {
    if (ownerId !== null) this.agent(ownerId)
    // 单条就超过上限的经验永远无法带入，保存时就拒绝。
    if (estimateTokens(experienceText({ text, condition })) > EXPERIENCE_BUDGET) {
      throw new AppError(422, 'experience_too_long', '这条经验过长，请精简到两千字以内')
    }
  }

  #checkExperienceVersion(experience: Experience, expected: number): void {
    if (experience.version !== expected) {
      throw new AppError(409, 'version_conflict', '这条经验已在别处改动，请查看最新内容', { currentVersion: experience.version })
    }
  }

  #checkConfirmed(actual: Experience[], confirmed: ExperienceRef[]): void {
    if (!sameRefs(actual, confirmed)) {
      throw new AppError(409, 'experiences_changed', '受影响的经验有变化，请核对清单后再确认')
    }
  }

  #record(kind: string, threadId: string | null, agentId: string | null, data: Record<string, unknown>): void {
    this.#run('INSERT INTO trial_events (at, kind, thread_id, agent_id, data) VALUES (?, ?, ?, ?, ?)',
      Date.now(), kind, threadId, agentId, JSON.stringify(data))
  }

  /** 在加入之前调用：记下选了谁，以及当时有没有带个人经验的旧成员可选。 */
  #recordInvite(threadId: string, agentId: string, isNew: boolean): void {
    const available = this.listExperiences().filter((item) => item.enabled === 1)
    const choices = this.listAgents().filter((agent) => (agent.id !== agentId || !isNew) && !this.#isMember(threadId, agent.id))
    this.#record('invited', threadId, agentId, {
      isNew,
      personal: available.filter((item) => item.ownerId === agentId).length,
      shared: available.filter((item) => item.ownerId === null).length,
      existingChoices: choices.length,
      choicesWithPersonal: choices.filter((agent) => available.some((item) => item.ownerId === agent.id)).length,
      newFirst: this.#get<{ value: number }>('SELECT new_first AS value FROM threads WHERE id = ?', threadId)!.value === 1,
    })
  }

  trialEvents() {
    return this.#all<{ at: number; kind: string; threadId: string | null; agentId: string | null; data: string }>(
      'SELECT at, kind, thread_id AS threadId, agent_id AS agentId, data FROM trial_events ORDER BY id',
    ).map((event) => ({ ...event, data: JSON.parse(event.data) as Record<string, unknown> }))
  }

  /** 删除后清空预写日志，配合 secure_delete，使正文不再留在数据库文件里。 */
  #purge(): void {
    this.#db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  }

  #checkVersion(thread: Thread, expected: number): void {
    if (thread.turnVersion !== expected) {
      throw new AppError(409, 'version_conflict', '讨论已有新的改动，请查看后再试', { currentVersion: thread.turnVersion })
    }
  }
}

/** 发给模型的经验正文。适用条件原样附上，由模型结合当前问题判断。 */
function experienceText({ text, condition }: { text: string; condition: string }): string {
  return condition === '' ? text : `适用条件：${condition}\n${text}`
}

function isAvailable(experience: Experience, agentId: string): boolean {
  return experience.enabled === 1 && (experience.ownerId === null || experience.ownerId === agentId)
}

function sameRefs(a: ExperienceRef[], b: ExperienceRef[]): boolean {
  const key = (refs: ExperienceRef[]) => refs.map((ref) => `${ref.id}:${ref.version}`).sort().join()
  return key(a) === key(b)
}
