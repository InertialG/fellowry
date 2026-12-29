import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { accept, next, MAX_REPLIES, type Action, type Turn as Progress } from '../core/controller.ts'
import { acceptLearned, type ReflectRequest } from '../core/reflect.ts'
import type { Line } from '../core/request.ts'
import { selectExperiences } from '../core/select.ts'
import { estimateTokens, parseJson, recent } from '../core/text.ts'
import { SIMULATED_MODELS, type Call, type ModelProfile, type ModelResult, type ProviderFailure, type Usage } from './provider.ts'

/** 各项输入的上限（估算 token）。固定背景、工作说明和问题的长度由接口限制，总是完整带入；历史从最近的往前取。 */
export const HISTORY_BUDGET = 16_000
const DECIDE_BUDGET = 6000
const REFLECT_BUDGET = 12_000
/** 总结失败后隔多久再试，都失败就等下一次讨论停下来。 */
const REFLECT_RETRY_MS = [30_000, 120_000, 600_000]
/** 重试也不会好的失败，要用户先处理。 */
const HOPELESS = ['provider_auth', 'provider_balance', 'content_filtered']
const NOT_REFLECTING = `NOT EXISTS (SELECT 1 FROM reflections WHERE thread_id = threads.id AND status = 'running')`
/** 一次带入的经验合计上限。放不下时优先带与问题相关的。 */
export const EXPERIENCE_BUDGET = 2000
/** 讨论安静这么久，就当作告一段落。 */
const QUIET_MS = 90_000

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
  /** auto 表示讨论告一段落后自动形成。 */
  origin: 'user' | 'auto'
  reflectionId: string | null
  /** 被哪条新经验取代。被取代的不再带入，撤回新的就恢复。 */
  replacedBy: string | null
  createdAt: number
  /** 早期版本从成员的回答整段存下、此后没有改过的。没有提炼过。 */
  raw: number
}
/** 用户看到并确认过的那一版经验。 */
export type ExperienceRef = { id: string; version: number }
/** 某次回答实际带入的经验。正文只在经验仍是当时那一版时给出。 */
export type Provided = { id: string; shared: boolean; state: 'same' | 'changed' | 'deleted'; text: string | null }
type StoredRef = ExperienceRef & { shared: boolean }
/** 新成员的资料，都可以省略。 */
export type AgentInput = { name?: string; intro?: string; instructions?: string; modelId?: string }
export type Message = {
  id: string; seq: number; agentId: string | null; text: string; createdAt: number
  /** host：主持人的话。partial：说到一半被停下，保留已经看到的部分。 */
  kind: 'chat' | 'host' | 'partial'
}
export type TurnStatus = 'active' | 'done' | 'failed' | 'stopped' | 'superseded' | 'interrupted'
export type Turn = {
  id: string; threadId: string; mode: 'answer' | 'auto'; questionId: string; status: TurnStatus; reason: string | null
  /** 当前或最后一步。decide 表示正在决定谁接话。 */
  runId: string; step: 'reply' | 'decide'; agentId: string; note: string; provider: string; model: string
}
export type TurnRequest = {
  operationId: string
  /** 指定谁回答。省略时，只有一位成员就由 TA 回答，有多位就自动接话。 */
  targetId?: string
  /** 用户本次取消带入的经验 ID。其余适用的经验由服务端带入。 */
  excluded: string[]
  /** 新问题的正文。重新发送时省略，改传 retryOf。 */
  text?: string
  retryOf?: string
}
export type Reflection = {
  id: string; status: 'running' | 'done' | 'failed'; manual: number; uptoSeq: number; learned: number; createdAt: number
}
export type PublishOutcome = 'published' | 'duplicate' | 'stale'

const AGENT = 'id, name, intro, instructions, model_id AS modelId, version, config_version AS configVersion'
const THREAD = 'id, title, background, turn_version AS turnVersion, archived_at AS archivedAt'
const EXPERIENCE = `id, text, condition, owner_id AS ownerId, source_thread_id AS sourceThreadId,
  source_message_id AS sourceMessageId, source_deleted AS sourceDeleted, enabled, version,
  origin, reflection_id AS reflectionId, replaced_by AS replacedBy, created_at AS createdAt,
  origin = 'user' AND EXISTS (SELECT 1 FROM messages m WHERE m.id = experiences.source_message_id AND m.agent_id IS NOT NULL
    AND trim(m.text) = trim(experiences.text)) AS raw`
const TURN = `SELECT t.id, t.thread_id AS threadId, t.mode, t.question_id AS questionId, t.status, t.reason,
  r.id AS runId, r.kind AS step, r.agent_id AS agentId, r.note, r.provider, r.model
  FROM turns t JOIN runs r ON r.turn_id = t.id AND r.step = (SELECT max(step) FROM runs WHERE turn_id = t.id)`

type RunRow = {
  id: string; status: string; kind: 'reply' | 'decide'; agentId: string; configVersion: number; model: string; note: string
  turnId: string; threadId: string; turnVersion: number; turnStatus: string
  questionId: string; experiences: string; replies: number; decisions: number
}
type Material = {
  request: ReflectRequest; owners: Map<string, string | null>; sources: Map<string, string>; known: Map<string, ExperienceRef>
  /** 实际送去总结的最后一条消息，以及后面是否还有没装下的。 */
  upto: number; more: boolean
}
type Spoken = Message & { author: string | null; turnId: string | null }

const isFeedback = (item: Spoken) => item.agentId === null && item.kind === 'chat'

export class Store {
  readonly #db: DatabaseSync
  /** 当前可用的模型，第一个是新成员的默认选择。 */
  readonly models: readonly ModelProfile[]
  readonly #quietMs: number
  /** 正在生成的正文，只在内存里。停下时保留用户已经看到的部分，其他原因作废时丢弃。 */
  readonly #drafts = new Map<string, string>()
  /** 正在进行的选人用到的候选，按代号顺序。期间候选可能变化，因此以发出时的为准。 */
  readonly #offered = new Map<string, string[]>()
  /** 正在进行的总结用到的代号对照。成员和经验可能在总结期间变化，因此以开始时的为准。 */
  readonly #materials = new Map<string, Material>()
  constructor(db: DatabaseSync, models: readonly ModelProfile[] = SIMULATED_MODELS, quietMs = QUIET_MS) {
    this.#db = db
    this.models = models
    this.#quietMs = quietMs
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

  createAgent(input: AgentInput = {}): Agent {
    return this.#tx(() => this.#insertAgent(input))
  }

  #insertAgent(input: AgentInput): Agent {
    const id = randomUUID()
    const count = this.#get<{ n: number }>('SELECT count(*) AS n FROM agents')!.n
    this.#run(
      'INSERT INTO agents (id, name, intro, instructions, model_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      id, input.name ?? `成员 ${count + 1}`, input.intro ?? '', input.instructions ?? '',
      this.#model(input.modelId ?? this.models[0]!.id).id, Date.now(),
    )
    return this.agent(id)
  }

  /** 成员的经历：参与过哪些讨论，说过多少次，带着经验回答过多少次。经验本身在 state 里。 */
  agentHistory(id: string) {
    this.agent(id)
    return {
      createdAt: this.#get<{ at: number }>('SELECT created_at AS at FROM agents WHERE id = ?', id)!.at,
      threads: this.#all<{ id: string; title: string; archivedAt: number | null; joined: number; replies: number; firstAt: number; lastAt: number }>(
        `SELECT h.id, h.title, h.archived_at AS archivedAt, max(j.joined) AS joined, sum(j.replies) AS replies, min(j.at) AS firstAt, max(j.at) AS lastAt
         FROM (SELECT thread_id, 1 AS joined, 0 AS replies, joined_at AS at FROM memberships WHERE agent_id = ?
               UNION ALL SELECT thread_id, 0, 1, created_at FROM messages WHERE agent_id = ?) j
         JOIN threads h ON h.id = j.thread_id GROUP BY h.id ORDER BY lastAt DESC`, id, id,
      ),
      carried: this.#get<{ n: number }>(
        `SELECT count(*) AS n FROM runs WHERE agent_id = ? AND kind = 'reply' AND status = 'done' AND experiences <> '[]'`, id,
      )!.n,
    }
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
          `SELECT DISTINCT t.thread_id AS threadId FROM turns t JOIN runs r ON r.turn_id = t.id
           WHERE t.status = 'active' AND r.status IN ('queued', 'running') AND r.agent_id = ?`, id,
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

  /** 页面用的经验列表：附上来源原话和带入过多少次回答。 */
  describeExperiences() {
    return this.#all<Experience & { sourceText: string | null; uses: number; /** 整段存下的这条，已有哪条自动经验讲的是同一处。 */ refinedBy: string | null }>(
      `WITH used AS (SELECT json_extract(j.value, '$.id') AS used_id, count(*) AS n FROM runs r, json_each(r.experiences) j
         WHERE r.kind = 'reply' AND r.status = 'done' GROUP BY 1)
       SELECT ${EXPERIENCE}, (SELECT substr(m.text, 1, 300) FROM messages m WHERE m.id = experiences.source_message_id) AS sourceText,
         coalesce((SELECT n FROM used WHERE used_id = experiences.id), 0) AS uses,
         (SELECT e.id FROM messages m JOIN messages said ON said.thread_id = m.thread_id AND said.seq IN (
              (SELECT max(seq) FROM messages WHERE thread_id = m.thread_id AND seq < m.seq AND agent_id IS NULL AND kind = 'chat'),
              (SELECT min(seq) FROM messages WHERE thread_id = m.thread_id AND seq > m.seq AND agent_id IS NULL AND kind = 'chat'))
            JOIN experiences e ON e.source_message_id = said.id AND e.origin = 'auto' AND e.enabled = 1 AND e.replaced_by IS NULL
              AND (e.owner_id IS NULL OR e.owner_id = experiences.owner_id)
          WHERE m.id = experiences.source_message_id AND m.agent_id IS NOT NULL AND experiences.origin = 'user'
            AND trim(m.text) = trim(experiences.text) ORDER BY e.created_at DESC LIMIT 1) AS refinedBy
       FROM experiences ORDER BY owner_id IS NOT NULL, created_at, rowid`,
    )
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
      // 重新启用被取代的经验，等于不接受取代。
      const replacedBy = input.enabled === true ? null : old.replacedBy
      if (text === old.text && condition === old.condition && ownerId === old.ownerId && enabled === old.enabled && replacedBy === old.replacedBy) return old
      this.#checkExperience(text, condition, ownerId)
      this.#run(
        'UPDATE experiences SET text = ?, condition = ?, owner_id = ?, enabled = ?, replaced_by = ?, version = version + 1 WHERE id = ?',
        text, condition, ownerId, enabled, replacedBy, id,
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
    return this.#all<{ id: string; title: string; archivedAt: number | null; working: number; workingAgentId: string | null; lastAt: number }>(
      `SELECT h.id, h.title, h.archived_at AS archivedAt, t.id IS NOT NULL AS working,
         (SELECT r.agent_id FROM runs r WHERE r.turn_id = t.id AND r.kind = 'reply' AND r.status IN ('queued', 'running')) AS workingAgentId,
         max(h.created_at, coalesce((SELECT max(created_at) FROM messages WHERE thread_id = h.id), 0)) AS lastAt
       FROM threads h LEFT JOIN turns t ON t.thread_id = h.id AND t.status = 'active' ORDER BY lastAt DESC, h.rowid DESC`,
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
    const reflectAt = this.#get<{ at: number | null }>('SELECT reflect_at AS at FROM threads WHERE id = ?', id)!.at
    return {
      ...thread,
      members: this.#members(id),
      messages: this.#all<Message & { author: string | null; refs: string | null; note: string | null; runId: string | null }>(
        `SELECT m.id, m.seq, m.agent_id AS agentId, m.text, m.kind, m.created_at AS createdAt, a.name AS author, r.experiences AS refs, r.note, r.id AS runId
         FROM messages m LEFT JOIN agents a ON a.id = m.agent_id LEFT JOIN runs r ON r.id = m.run_id AND r.kind = 'reply'
         WHERE m.thread_id = ? ORDER BY m.seq`, id,
      ).map(({ refs, ...message }) => ({ ...message, provided: refs === null ? null : provided(refs) })),
      latestTurn: this.#latestTurn(id) ?? null,
      reflections: this.#all<Reflection>(
        `SELECT id, status, manual, upto_seq AS uptoSeq, learned, created_at AS createdAt FROM reflections WHERE thread_id = ? ORDER BY rowid`, id,
      ),
      /** 预计什么时候自动总结，空表示没有安排。 */
      reflectAt,
      /** 有没有还没总结过的用户发言。 */
      hasNews: this.#news(id) !== undefined,
    }
  }

  /** 新建讨论，同时邀请已有成员或新建成员加入。 */
  createThread(input: { title: string; background?: string; members?: (AgentInput & { agentId?: string })[] }): Thread {
    return this.#tx(() => {
      const id = randomUUID()
      this.#run('INSERT INTO threads (id, title, background, created_at) VALUES (?, ?, ?, ?)', id, input.title, input.background ?? '', Date.now())
      for (const member of input.members ?? []) this.#join(id, member)
      return this.thread(id)
    })
  }

  /** 改标题不影响正在进行的回答。 */
  renameThread(id: string, title: string): Thread {
    this.#openThread(id)
    this.#run('UPDATE threads SET title = ? WHERE id = ?', title, id)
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
      for (const table of ['turns', 'messages', 'memberships', 'reflections']) this.#run(`DELETE FROM ${table} WHERE thread_id = ?`, id)
      this.#run('DELETE FROM threads WHERE id = ?', id)
      this.#dropOutdatedRuns()
    })
    this.#purge()
  }

  /** 邀请已有成员。不传 agentId 时按给出的资料新建一位并加入。重复邀请无副作用。 */
  invite(threadId: string, member: AgentInput & { agentId?: string } = {}): Agent {
    return this.#tx(() => {
      this.#openThread(threadId)
      return this.#join(threadId, member)
    })
  }

  #join(threadId: string, { agentId, ...profile }: AgentInput & { agentId?: string }): Agent {
    const agent = agentId === undefined ? this.#insertAgent(profile) : this.agent(agentId)
    if (!this.#isMember(threadId, agent.id)) {
      this.#run('INSERT INTO memberships (thread_id, agent_id, joined_at) VALUES (?, ?, ?)', threadId, agent.id, Date.now())
      this.#advance(threadId, 'superseded', 'members_changed')
    }
    return agent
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
   * 发送一个问题。按服务端当前的成员、背景和经验执行，不要求页面先核对一遍。
   * 讨论里正在进行的一轮会被打断，已经说出的部分保留。
   */
  createTurn(threadId: string, request: TurnRequest): Turn {
    if ((request.text === undefined) === (request.retryOf === undefined)) {
      throw new AppError(422, 'question_required', '请填写问题')
    }
    return this.#tx(() => {
      this.thread(threadId)
      const sent = this.#get<{ id: string; retryOf: string | null; text: string }>(
        `SELECT t.id, t.retry_of AS retryOf, m.text FROM turns t
         JOIN messages m ON m.id = t.question_id WHERE t.thread_id = ? AND t.operation_id = ?`,
        threadId, request.operationId,
      )
      if (sent) {
        const same = sent.retryOf === (request.retryOf ?? null) && (request.text === undefined || request.text === sent.text)
        if (!same) throw new AppError(409, 'operation_reused', '该操作编号已用于另一次发送')
        return this.turn(sent.id)
      }

      this.#openThread(threadId)
      const members = this.#members(threadId)
      if (members.length === 0) throw new AppError(422, 'no_members', '先邀请一位成员，再开始提问')
      const mode = request.targetId === undefined && members.length > 1 ? 'auto' : 'answer'
      const usable = members.filter((agent) => this.#available(agent))
      const speakers = mode === 'auto' && usable.length > 0 ? usable
        : [request.targetId === undefined ? members[0]! : this.#member(threadId, request.targetId)]
      // 自动接话时谁都可能发言，因此每一位的供应商都要确认过。
      for (const agent of speakers) this.#checkConsent(agent)
      const first = speakers[0]!

      const questionId = request.retryOf === undefined ? undefined : this.#retryQuestion(threadId, request.retryOf)
      if (questionId === undefined) this.#keepDraft(threadId)
      const version = this.#advance(threadId, 'superseded', 'new_message')
      this.#run('UPDATE threads SET reflect_at = NULL WHERE id = ?', threadId)
      const id = randomUUID()
      this.#run(
        `INSERT INTO turns (id, thread_id, operation_id, version, mode, target_id, target_config_version,
         question_id, retry_of, excluded, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
        id, threadId, request.operationId, version, mode, first.id, first.configVersion,
        questionId ?? this.#insertMessage(threadId, request.text!, null, null), request.retryOf ?? null, JSON.stringify(request.excluded), Date.now(),
      )
      this.#schedule(id, { kind: 'start' })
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
      if (turn.status === 'active') {
        this.#keepDraft(turn.threadId)
        this.#advance(turn.threadId, 'stopped', 'user_stopped')
        this.#planReflection(turn.threadId)
      }
      return this.turn(id)
    })
  }

  /** 启动时调用。上一个进程留下的在途请求无法确认是否已计费，一律交给用户决定是否重发。 */
  interruptActiveTurns(): number {
    return this.#tx(() => {
      const active = this.#all<{ threadId: string }>(`SELECT thread_id AS threadId FROM turns WHERE status = 'active'`)
      for (const { threadId } of active) this.#advance(threadId, 'interrupted', 'server_restarted')
      // 总结被打断不影响讨论，启动后重新做一次。
      this.#run(`UPDATE threads SET reflect_at = ? WHERE id IN (SELECT thread_id FROM reflections WHERE status = 'running')`, Date.now())
      this.#run(`UPDATE reflections SET status = 'failed', error = 'server_restarted' WHERE status = 'running'`)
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

  /** 首次发给一家供应商前须由用户确认，把说明随错误一起返回给页面展示。 */
  #checkConsent(agent: Agent): void {
    const { provider, disclosure } = this.#model(agent.modelId)
    if (disclosure === null || this.#consented(agent)) return
    throw new AppError(409, 'consent_required', `首次使用 ${provider} 前请先确认`, { provider, disclosure })
  }

  #consented(agent: Agent): boolean {
    const { provider, disclosure } = this.#model(agent.modelId)
    return disclosure === null ||
      this.#get('SELECT 1 FROM provider_consents WHERE provider = ? AND disclosure = ?', provider, disclosure.version) !== undefined
  }

  /** 模型仍可用。去掉密钥后，原来的成员会暂时不能发言。 */
  #available(agent: Agent): boolean {
    return this.models.some((item) => item.id === agent.modelId)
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

  /** 逐段记下正在生成的正文，供页面显示。不再有效的请求返回 false。 */
  draft(runId: string, delta: string): boolean {
    if (!this.isRunning(runId)) return false
    this.#drafts.set(runId, (this.#drafts.get(runId) ?? '') + delta)
    return true
  }

  /** 正在生成的全部正文，页面刚连上时用它补齐。 */
  drafts(): { runId: string; text: string }[] {
    return [...this.#drafts].map(([runId, text]) => ({ runId, text }))
  }

  /** 领取一个未发送的步骤并预扣次数。提交后才可访问模型。返回 undefined 表示不应再发送。 */
  claim(runId: string): { model: string; call: Call } | undefined {
    return this.#tx(() => {
      const run = this.#runRow(runId)
      if (run?.status !== 'queued' || this.#dropIfOutdated(run)) return undefined
      this.#run(`UPDATE runs SET status = 'running', started_at = ? WHERE id = ?`, Date.now(), runId)
      const column = run.kind === 'reply' ? 'replies' : 'decisions'
      this.#run(`UPDATE turns SET ${column} = ${column} + 1 WHERE id = ?`, run.turnId)
      return { model: run.model, call: run.kind === 'reply' ? this.#replyCall(run) : this.#decideCall(run) }
    })
  }

  #replyCall(run: RunRow): Call {
    const agent = this.agent(run.agentId)
    const { question, history, replies } = this.#conversation(run)
    const line = (item: Spoken): Line => ({ ...lineOf(item), own: item.agentId === agent.id })
    return {
      kind: 'reply',
      request: {
        agentName: agent.name, intro: agent.intro, instructions: agent.instructions,
        others: this.#members(run.threadId).filter((item) => item.id !== agent.id).map(({ name, intro }) => ({ name, intro })),
        background: this.thread(run.threadId).background,
        experiences: (JSON.parse(run.experiences) as StoredRef[]).map((ref) => experienceText(this.experience(ref.id))),
        history: recent(history, HISTORY_BUDGET).map(line), question: question.text, replies: replies.map(line), handoff: run.note,
      },
    }
  }

  #decideCall(run: RunRow): Call {
    const { question, history, replies } = this.#conversation(run)
    const candidates = this.#candidates(run)
    this.#offered.set(run.id, candidates.map((agent) => agent.id))
    return {
      kind: 'decide',
      request: {
        candidates: candidates.map(({ name, intro }, index) => ({ id: `m${index + 1}`, name, intro })),
        background: this.thread(run.threadId).background,
        history: recent(history, DECIDE_BUDGET).map(lineOf), question: question.text, replies: replies.map(lineOf),
        remaining: MAX_REPLIES - run.replies,
      },
    }
  }

  /** 问题、它之前的发言，以及这一轮已有的回答。重发时，上次没完成的部分不算在内。 */
  #conversation(run: RunRow): { question: Spoken; history: Spoken[]; replies: Spoken[] } {
    const all = this.#spoken(run.threadId)
    const question = all.find((item) => item.id === run.questionId)!
    return {
      question,
      history: all.filter((item) => item.seq < question.seq),
      replies: all.filter((item) => item.turnId === run.turnId && item.kind === 'chat'),
    }
  }

  #spoken(threadId: string): Spoken[] {
    return this.#all(
      `SELECT m.id, m.seq, m.agent_id AS agentId, m.text, m.kind, m.created_at AS createdAt, a.name AS author, r.turn_id AS turnId
       FROM messages m LEFT JOIN agents a ON a.id = m.agent_id LEFT JOIN runs r ON r.id = m.run_id
       WHERE m.thread_id = ? ORDER BY m.seq`, threadId,
    )
  }

  /** 可以接话的成员。刚说完的那位不会紧接着再说一次。 */
  #candidates(run: { turnId: string; threadId: string }): Agent[] {
    const last = this.#get<{ agentId: string }>(
      `SELECT agent_id AS agentId FROM runs WHERE turn_id = ? AND kind = 'reply' AND status = 'done' ORDER BY step DESC LIMIT 1`, run.turnId,
    )?.agentId
    return this.#members(run.threadId).filter((agent) => agent.id !== last && this.#available(agent) && this.#consented(agent))
  }

  /** 提交结果。所有核对与写入在同一事务内，任一不符则丢弃正文。 */
  publish(runId: string, result: ModelResult): PublishOutcome {
    return this.#tx(() => {
      const run = this.#runRow(runId)
      if (run?.status === 'done') return 'duplicate'
      // 回答作废也可能已计费，用量照记。
      if (run) this.#recordUsage('runs', runId, result.usage)
      if (run?.status !== 'running' || this.#dropIfOutdated(run)) return 'stale'
      this.#run(`UPDATE runs SET status = 'done', finished_at = ? WHERE id = ?`, Date.now(), runId)
      if (run.kind === 'reply') {
        this.#insertMessage(run.threadId, result.text, run.agentId, runId)
        this.#schedule(run.turnId, { kind: 'reply' })
      } else this.#applyDecision(run, result.text)
      this.#forget(runId)
      return 'published'
    })
  }

  /** 选人只是辅助：结果不合格时，还没人回答就请第一位成员，已有回答就到此为止。 */
  #applyDecision(run: RunRow, text: string): void {
    const offered = this.#offered.get(run.id) ?? []
    const available = this.#candidates(run).map((agent) => agent.id)
    const accepted = accept(parseJson(text), { candidates: offered.map((_, index) => `m${index + 1}`), replies: run.replies })
    let action: Action = accepted.ok ? accepted.action : { action: 'agent', id: '', text: '' }
    if (action.action === 'agent') {
      const chosen = offered[Number(action.id.slice(1)) - 1]
      // 选中的成员在选人期间换成了不能用的模型，也按不合格处理。
      if (chosen !== undefined && available.includes(chosen)) return this.#schedule(run.turnId, { kind: 'decision', action: { ...action, id: chosen } })
      if (run.replies === 0 && available.length > 0) return this.#pickDefault(run)
      action = { action: 'stop', text: run.replies === 0 ? '目前没有成员可以回答，请检查成员的模型设置。' : '已经回答过了' }
    }
    // 向用户提问，或者一个人都没回答就结束时，要让用户看到原因。
    if (action.action === 'user' || run.replies === 0) this.#insertMessage(run.threadId, action.text, null, run.id, 'host')
    this.#schedule(run.turnId, { kind: 'decision', action })
  }

  /** 选不出人时的默认人选：问题里提到名字的，否则第一位。 */
  #pickDefault(run: RunRow): void {
    const { text } = this.#get<{ text: string }>('SELECT text FROM messages WHERE id = ?', run.questionId)!
    const candidates = this.#candidates(run)
    const agent = candidates.find((item) => text.includes(item.name)) ?? candidates[0]!
    this.#schedule(run.turnId, { kind: 'decision', action: { action: 'agent', id: agent.id, text: '' } })
  }

  /** 供应商失败、超时或返回空内容。不自动重试回答，选人失败则直接请默认人选。 */
  fail(runId: string, error: 'timeout' | 'empty_reply' | ProviderFailure, usage: Usage | null = null): void {
    this.#tx(() => {
      const run = this.#runRow(runId)
      if (run) this.#recordUsage('runs', runId, usage)
      if (run?.status !== 'running') return
      this.#forget(runId)
      this.#run(`UPDATE runs SET status = 'failed', error = ?, finished_at = ? WHERE id = ?`, error, Date.now(), runId)
      // 已经有人回答过，选人失败就当作到此为止，不必让用户处理。
      if (run.kind === 'decide' && run.replies > 0) return this.#finish(run.turnId, run.threadId)
      if (run.kind === 'decide' && !HOPELESS.includes(error) && !this.#dropIfOutdated(run) && this.#candidates(run).length > 0) return this.#pickDefault(run)
      this.#run(`UPDATE turns SET status = 'failed', reason = ? WHERE id = ? AND status = 'active'`, error, run.turnId)
    })
  }

  // ---- 总结经验 ----

  /** 到时间该总结的讨论。上一次总结还没结束的先等着，计划保留，结束后再开始。 */
  dueReflections(now = Date.now()): string[] {
    return this.#all<{ id: string }>(`SELECT id FROM threads WHERE reflect_at <= ? AND ${NOT_REFLECTING} ORDER BY reflect_at`, now).map((item) => item.id)
  }

  nextReflectionAt(): number | null {
    return this.#get<{ at: number | null }>(`SELECT min(reflect_at) AS at FROM threads WHERE ${NOT_REFLECTING}`)!.at
  }

  isReflecting(id: string): boolean {
    return this.#get(`SELECT 1 FROM reflections WHERE id = ? AND status = 'running'`, id) !== undefined
  }

  /** 用户要求现在就总结。 */
  requestReflection(threadId: string): void {
    this.#tx(() => {
      this.#openThread(threadId)
      if (this.#reflecting(threadId)) return
      if (this.#latestTurn(threadId)?.status === 'active') throw new AppError(409, 'turn_active', '等成员说完再总结')
      const agent = this.#reflector(threadId)
      if (!this.#news(threadId) || !agent) throw new AppError(422, 'nothing_new', '还没有新的讨论内容可以总结')
      this.#checkConsent(agent)
      this.#run('UPDATE threads SET reflect_at = 0 WHERE id = ?', threadId)
    })
  }

  /** 登记一次总结并给出请求。返回 undefined 表示这次不需要总结。 */
  beginReflection(threadId: string): { id: string; model: string; call: Call } | undefined {
    return this.#tx(() => {
      const planned = this.#get<{ at: number | null }>('SELECT reflect_at AS at FROM threads WHERE id = ?', threadId)?.at
      if (planned === null || planned === undefined || this.#reflecting(threadId)) return undefined
      this.#run('UPDATE threads SET reflect_at = NULL WHERE id = ?', threadId)
      const agent = this.#reflector(threadId)
      const news = this.#news(threadId)
      if (!agent || !news || !this.#consented(agent) ||
        this.thread(threadId).archivedAt !== null || this.#latestTurn(threadId)?.status === 'active') return undefined
      const { model } = this.#model(agent.modelId)
      const id = randomUUID()
      const material = this.#reflectMaterial(threadId, news)
      this.#run(
        `INSERT INTO reflections (id, thread_id, agent_id, model, manual, after_seq, upto_seq, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?)`,
        id, threadId, agent.id, model, planned === 0 ? 1 : 0, news.after, material.upto, Date.now(),
      )
      this.#materials.set(id, material)
      return { id, model, call: { kind: 'reflect', request: material.request } }
    })
  }

  /** 保存总结出的经验。总结期间讨论可以继续，只要讨论和相关成员还在，结果就有效。 */
  finishReflection(id: string, result: ModelResult | { error: string; usage: Usage | null }): void {
    this.#tx(() => {
      this.#recordUsage('reflections', id, result.usage)
      const material = this.#materials.get(id)
      this.#materials.delete(id)
      const row = this.#get<{ threadId: string }>(`SELECT thread_id AS threadId FROM reflections WHERE id = ? AND status = 'running'`, id)
      if (!row || !material) return
      const { request, owners, sources, known } = material
      const learned = 'error' in result ? undefined : acceptLearned(parseJson(result.text), request)
      if (!learned) {
        const error = 'error' in result ? result.error : 'malformed'
        this.#run(`UPDATE reflections SET status = 'failed', error = ? WHERE id = ?`, error, id)
        // 有新消息就重新计次。不能按总结的范围计：内容太长分批时，范围不随新消息变化。
        const { count } = this.#get<{ count: number }>(
          `SELECT count(*) AS count FROM reflections WHERE thread_id = ? AND status = 'failed'
           AND created_at >= (SELECT max(created_at) FROM messages WHERE thread_id = ?)`, row.threadId, row.threadId,
        )!
        const wait = HOPELESS.includes(error) ? undefined : REFLECT_RETRY_MS[count - 1]
        // 讨论已有新的计划时，以新的为准。
        if (wait !== undefined) this.#run('UPDATE threads SET reflect_at = coalesce(reflect_at, ?) WHERE id = ?', Date.now() + wait, row.threadId)
        return
      }
      let saved = 0
      for (const item of learned) {
        const ownerId = owners.get(item.owner)!
        // 总结期间成员被删除，就不再留下 TA 的经验。
        if (ownerId !== null && !this.#get('SELECT 1 FROM agents WHERE id = ? AND deleted_at IS NULL', ownerId)) continue
        saved++
        const experienceId = randomUUID()
        this.#run(
          `INSERT INTO experiences (id, text, condition, owner_id, source_thread_id, source_message_id, origin, reflection_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'auto', ?, ?)`,
          experienceId, item.text, item.condition, ownerId, row.threadId, sources.get(item.source)!, id, Date.now(),
        )
        // 不改旧经验的版本，因此正在使用它的回答不受影响。
        const old = item.replaces === null ? undefined : known.get(item.replaces)
        if (old) this.#run('UPDATE experiences SET replaced_by = ? WHERE id = ? AND version = ? AND replaced_by IS NULL', experienceId, old.id, old.version)
      }
      this.#run(`UPDATE reflections SET status = 'done', learned = ? WHERE id = ?`, saved, id)
      // 这次没装下的接着总结。讨论已有新的计划时，以新的为准。
      if (material.more) this.#run('UPDATE threads SET reflect_at = coalesce(reflect_at, ?) WHERE id = ?', Date.now(), row.threadId)
    })
  }

  /**
   * 用代号组织材料，并给出代号与 ID 的对照。
   * 新内容从最早的开始取，一次装不下就分几次，因此不会有用户的话没看过就被当作总结过。余下的篇幅给前文。
   */
  #reflectMaterial(threadId: string, { after, upto }: { after: number; upto: number }): Material {
    const members = this.#members(threadId)
    const owners = new Map<string, string | null>([['all', null]])
    members.forEach((agent, index) => owners.set(`m${index + 1}`, agent.id))
    const codes = new Map([...owners].map(([code, id]) => [id, code]))
    const all = this.#spoken(threadId).filter((item) => item.seq <= upto)
    const news = all.filter((item) => item.seq > after)
    const batch: Spoken[] = []
    let left = REFLECT_BUDGET
    for (const item of news) {
      left -= estimateTokens(item.text)
      // 至少包含一条用户的话，否则这一次没有可学的。
      if (left < 0 && batch.some(isFeedback)) break
      batch.push(item)
    }
    const spoken = [...recent(all.filter((item) => item.seq <= after), Math.max(REFLECT_BUDGET - batch.reduce((sum, item) => sum + estimateTokens(item.text), 0), 0)), ...batch]
    const experiences = this.listExperiences().filter((item) => item.enabled === 1 && item.replacedBy === null && codes.has(item.ownerId))
    const request: ReflectRequest = {
      members: members.map(({ name, intro }, index) => ({ id: `m${index + 1}`, name, intro })),
      messages: spoken.map((item) => ({
        id: `s${item.seq}`, author: item.kind === 'host' ? '主持人' : item.author, text: item.text, fresh: item.seq > after,
      })),
      // 用户写的、改过的或亲手保存的经验以用户为准，不会被自动取代。
      known: experiences.map((item, index) => ({
        id: `e${index + 1}`, owner: codes.get(item.ownerId)!, text: item.text, condition: item.condition,
        replaceable: item.origin === 'auto' && item.version === 1, raw: item.raw === 1,
      })),
    }
    return {
      request, owners, upto: batch.at(-1)!.seq, more: batch.length < news.length, sources: new Map(spoken.map((item) => [`s${item.seq}`, item.id])),
      known: new Map(experiences.map((item, index) => [`e${index + 1}`, { id: item.id, version: item.version }])),
    }
  }

  #reflecting(threadId: string): boolean {
    return this.#get(`SELECT 1 FROM reflections WHERE thread_id = ? AND status = 'running'`, threadId) !== undefined
  }

  /** 上次总结之后的新内容。没有用户的新发言就没有可学的。 */
  #news(threadId: string): { after: number; upto: number } | undefined {
    const after = this.#get<{ seq: number }>(
      `SELECT coalesce(max(upto_seq), 0) AS seq FROM reflections WHERE thread_id = ? AND status = 'done'`, threadId,
    )!.seq
    const upto = this.#get<{ seq: number }>('SELECT coalesce(max(seq), 0) AS seq FROM messages WHERE thread_id = ?', threadId)!.seq
    const spoke = this.#get(`SELECT 1 FROM messages WHERE thread_id = ? AND seq > ? AND agent_id IS NULL AND kind = 'chat'`, threadId, after)
    return spoke ? { after, upto } : undefined
  }

  /** 用最近发言的成员的模型来总结。 */
  #reflector(threadId: string): Agent | undefined {
    const last = this.#spoken(threadId).findLast((item) => item.agentId !== null)?.agentId
    const members = this.#members(threadId).filter((agent) => this.#available(agent))
    return last === undefined ? undefined : members.find((agent) => agent.id === last) ?? members[0]
  }

  #planReflection(threadId: string): void {
    this.#run('UPDATE threads SET reflect_at = ? WHERE id = ?', Date.now() + this.#quietMs, threadId)
  }

  // ---- 内部 ----

  /** 供应商没有给出用量时保持为空，表示未知。 */
  #recordUsage(table: 'runs' | 'reflections', id: string, usage: Usage | null): void {
    if (usage) this.#run(`UPDATE ${table} SET input_tokens = ?, output_tokens = ? WHERE id = ?`, usage.input, usage.output, id)
  }

  /** 一次请求结束后，清掉它在内存里的内容。 */
  #forget(runId: string): void {
    this.#drafts.delete(runId)
    this.#offered.delete(runId)
  }

  /** 停下或插话时，把用户已经看到的部分留作一条消息。 */
  #keepDraft(threadId: string): void {
    const run = this.#get<{ id: string; agentId: string }>(
      `SELECT r.id, r.agent_id AS agentId FROM runs r JOIN turns t ON t.id = r.turn_id
       WHERE t.thread_id = ? AND t.status = 'active' AND r.status = 'running' AND r.kind = 'reply'`, threadId,
    )
    const text = run && this.#drafts.get(run.id)?.trim()
    if (run && text) this.#insertMessage(threadId, text, run.agentId, run.id, 'partial')
  }

  /**
   * 递增讨论版本，并终止仍在进行的一轮。凡是会让在途回答过期的改动都走这里。
   * 其他讨论不受影响。
   */
  #advance(threadId: string, status: TurnStatus, reason: string): number {
    const running = this.#all<{ id: string }>(
      `SELECT r.id FROM runs r JOIN turns t ON t.id = r.turn_id WHERE t.thread_id = ? AND t.status = 'active' AND r.status = 'running'`, threadId,
    )
    for (const { id } of running) this.#forget(id)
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
  #schedule(turnId: string, last: Progress['last']): void {
    const turn = this.#get<{ threadId: string; mode: 'answer' | 'auto'; targetId: string; replies: number; decisions: number }>(
      `SELECT thread_id AS threadId, mode, target_id AS targetId, replies, decisions FROM turns WHERE id = ?`, turnId,
    )!
    const candidates = turn.mode === 'answer' ? [this.agent(turn.targetId)] : this.#candidates({ turnId, threadId: turn.threadId })
    const step = next({
      mode: turn.mode, candidates: candidates.map((item) => item.id), target: turn.targetId,
      replies: turn.replies, decisions: turn.decisions, last,
    })
    // 除了刚说完的那位，没有别人可以接话时也到此为止。
    if (step.do === 'wait' || candidates.length === 0) return this.#finish(turnId, turn.threadId)
    const agent = step.do === 'reply' ? candidates.find((item) => item.id === step.agentId)! : candidates[0]!
    const { provider, model } = step.do === 'reply' ? this.#model(agent.modelId) : this.#deciderFor(agent)
    const refs = step.do === 'reply' ? this.#carry(turnId, turn.threadId, agent.id) : []
    const note = last.kind === 'decision' && last.action.action === 'agent' ? last.action.text : ''
    this.#run('UPDATE turns SET target_id = ?, target_config_version = ? WHERE id = ?', agent.id, agent.configVersion, turnId)
    this.#run(
      `INSERT INTO runs (id, turn_id, step, kind, agent_id, config_version, provider, model, note, experiences, status)
       VALUES (?, ?, (SELECT count(*) + 1 FROM runs WHERE turn_id = ?), ?, ?, ?, ?, ?, ?, ?, 'queued')`,
      randomUUID(), turnId, turnId, step.do, agent.id, agent.configVersion, provider, model, note, JSON.stringify(refs),
    )
  }

  /** 选人用同一家供应商排在最前的模型，不会把内容发给用户没确认过的供应商。 */
  #deciderFor(agent: Agent): ModelProfile {
    const { provider } = this.#model(agent.modelId)
    return this.models.find((item) => item.provider === provider)!
  }

  /** 这位成员这次带入的经验：适用的、没被取消的，放不下时优先与问题相关的。 */
  #carry(turnId: string, threadId: string, agentId: string): StoredRef[] {
    const { excluded, question } = this.#get<{ excluded: string; question: string }>(
      'SELECT t.excluded, m.text AS question FROM turns t JOIN messages m ON m.id = t.question_id WHERE t.id = ?', turnId,
    )!
    const skip = new Set(JSON.parse(excluded) as string[])
    const { title, background } = this.thread(threadId)
    const items = this.listExperiences().filter((item) => isAvailable(item, agentId) && !skip.has(item.id))
      .sort((a, b) => a.createdAt - b.createdAt)
    return selectExperiences(items, `${title}\n${background}\n${question}`, EXPERIENCE_BUDGET)
      .map((item) => ({ id: item.id, version: item.version, shared: item.ownerId === null }))
  }

  #finish(turnId: string, threadId: string): void {
    this.#run(`UPDATE turns SET status = 'done' WHERE id = ?`, turnId)
    this.#planReflection(threadId)
  }

  /** 讨论删除后，它的请求也不存在了。 */
  #runRow(id: string): RunRow | undefined {
    return this.#get<RunRow>(
      `SELECT r.id, r.status, r.kind, r.agent_id AS agentId, r.config_version AS configVersion, r.model, r.note, r.experiences,
       t.id AS turnId, t.thread_id AS threadId, t.version AS turnVersion, t.status AS turnStatus,
       t.question_id AS questionId, t.replies, t.decisions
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
    this.#forget(run.id)
    this.#run(`UPDATE runs SET status = 'stale', error = ?, finished_at = ? WHERE id = ?`, reason, Date.now(), run.id)
    this.#run(`UPDATE turns SET status = 'superseded', reason = ? WHERE id = ? AND status = 'active'`, reason, run.turnId)
    return true
  }

  #experiencesHold(run: RunRow): boolean {
    return (JSON.parse(run.experiences) as StoredRef[]).every((ref) => {
      const now = this.#get<Experience>(`SELECT ${EXPERIENCE} FROM experiences WHERE id = ?`, ref.id)
      // 被新经验取代不算改动，在途的回答照常完成。
      return now !== undefined && now.version === ref.version && isAvailable({ ...now, replacedBy: null }, run.agentId)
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
  #retryQuestion(threadId: string, turnId: string): string {
    const latest = this.#latestTurn(threadId)
    if (!latest || latest.id !== turnId || latest.status === 'active' || latest.status === 'done') {
      throw new AppError(409, 'not_retryable', '这次发送已不能重发，请刷新后查看')
    }
    return latest.questionId
  }

  #insertMessage(threadId: string, text: string, agentId: string | null, runId: string | null, kind: Message['kind'] = 'chat'): string {
    const id = randomUUID()
    this.#run(
      `INSERT INTO messages (id, thread_id, seq, agent_id, run_id, text, kind, created_at)
       VALUES (?, ?, (SELECT coalesce(max(seq), 0) + 1 FROM messages WHERE thread_id = ?), ?, ?, ?, ?, ?)`,
      id, threadId, threadId, agentId, runId, text, kind, Date.now(),
    )
    return id
  }

  #members(threadId: string): Agent[] {
    return this.#all(
      `SELECT ${AGENT} FROM agents JOIN memberships m ON m.agent_id = agents.id WHERE m.thread_id = ? ORDER BY m.joined_at, m.rowid`, threadId,
    )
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

const lineOf = ({ author, kind, text }: Spoken): Line => ({ author, own: false, host: kind === 'host', cut: kind === 'partial', text })

function isAvailable(experience: Experience, agentId: string): boolean {
  return experience.enabled === 1 && experience.replacedBy === null && (experience.ownerId === null || experience.ownerId === agentId)
}

function sameRefs(a: ExperienceRef[], b: ExperienceRef[]): boolean {
  const key = (refs: ExperienceRef[]) => refs.map((ref) => `${ref.id}:${ref.version}`).sort().join()
  return key(a) === key(b)
}
