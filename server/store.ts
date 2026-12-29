import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type { RecordRequest } from '../core/record.ts'
import { estimateTokens } from '../core/text.ts'
import { ABSORB, askOf, PARALLEL, wake, type Ask, type Judgement, type Line, type Segment, type Persona } from '../core/trunk.ts'
import { DEMO_MEMBERS, DEMO_ROOMS } from './demo.ts'
import { SIMULATED_MODELS, type ModelProfile, type Usage } from './provider.ts'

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

export type Agent = Persona & { id: string; modelId: string; version: number; demo: number }
export type AgentInput = Partial<Persona & { modelId: string }>
export type Fact = { id: string; text: string; fixed: number }
export type Room = { id: string; title: string; notice: string; parentId: string | null; parentSeq: number | null; demo: number; createdAt: number }
export type Post = { id: string; seq: number; agentId: string | null; author: string | null; kind: 'chat' | 'host' | 'partial'; text: string; forkId: string | null; createdAt: number }
export type Round = {
  id: string; roomId: string; afterSeq: number; targetId: string | null; nudge: string; wide: number
  status: 'active' | 'done' | 'failed' | 'stopped'; reason: string; createdAt: number
}
export type Fork = {
  id: string; agentId: string; roomId: string | null; roundId: string | null; kind: 'judge' | 'speak' | 'fold'; base: number
  status: 'running' | 'raised' | 'quiet' | 'offered' | 'merged' | 'dropped' | 'failed'
  thought: string; hold: string; fact: string; angle: string; draft: string; absorbed: number; uptoSeq: number; point: string; sourceRoomId: string | null; weight: number; error: string
  input: number | null; cached: number | null; output: number | null; createdAt: number; finishedAt: number | null
}
export type SegmentRow = Segment & { id: string; position: number; kind: 'talk' | 'note'; roomId: string | null; forkId: string | null; folded: number; createdAt: number }
/** 一次唤醒：读到哪里、内容是什么。 */
export type Reading = { input: string; upto: number; state: number }

const AGENT = 'id, name, intro, instructions, model_id AS modelId, version, demo'
const ROOM = 'id, title, notice, parent_id AS parentId, parent_seq AS parentSeq, demo, created_at AS createdAt'
const POST = 'id, seq, agent_id AS agentId, author, kind, text, fork_id AS forkId, created_at AS createdAt'
const ROUND = 'id, room_id AS roomId, after_seq AS afterSeq, target_id AS targetId, nudge, wide, status, reason, created_at AS createdAt'
const FORK = `id, agent_id AS agentId, room_id AS roomId, round_id AS roundId, kind, base, status, thought, hold, fact, angle, draft, absorbed, upto_seq AS uptoSeq, point, source_room_id AS sourceRoomId, weight, error,
  input_tokens AS input, cached_tokens AS cached, output_tokens AS output, created_at AS createdAt, finished_at AS finishedAt`
const SEGMENT = 'id, position, kind, room_id AS roomId, fork_id AS forkId, input, output, folded_into IS NOT NULL AS folded, created_at AS createdAt'
const TREE_LIMIT = 300

/** 数据库的全部读写。每个方法是一个事务，不调用模型。 */
export class Store {
  readonly models: readonly ModelProfile[]
  readonly decider: ModelProfile | null
  readonly #db: DatabaseSync

  constructor(db: DatabaseSync, models: readonly ModelProfile[] = SIMULATED_MODELS, decider: ModelProfile | null = null) {
    this.#db = db
    this.models = models
    this.decider = decider
  }

  #get<T>(sql: string, ...values: SQLInputValue[]): T | undefined { return this.#db.prepare(sql).get(...values) as T | undefined }
  #all<T>(sql: string, ...values: SQLInputValue[]): T[] { return this.#db.prepare(sql).all(...values) as T[] }
  #run(sql: string, ...values: SQLInputValue[]) { return this.#db.prepare(sql).run(...values) }
  #tx<T>(work: () => T): T {
    if (this.#db.isTransaction) return work()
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

  /** 启动时调用：上次退出时没做完的都不会再继续。 */
  interrupt(): number {
    return this.#tx(() => {
      this.#run(`UPDATE forks SET status = 'failed', error = 'server_restarted', finished_at = ? WHERE status = 'running'`, Date.now())
      return Number(this.#run(`UPDATE rounds SET status = 'stopped', reason = 'server_restarted' WHERE status = 'active'`).changes)
    })
  }

  // ---- 成员 ----

  agents(): Agent[] { return this.#all(`SELECT ${AGENT} FROM agents WHERE deleted_at IS NULL ORDER BY created_at, rowid`) }
  agent(id: string): Agent {
    const agent = this.#get<Agent>(`SELECT ${AGENT} FROM agents WHERE id = ? AND deleted_at IS NULL`, id)
    if (!agent) throw new AppError(404, 'agent_not_found', '找不到这位成员')
    return agent
  }

  createAgent(input: AgentInput, demo = 0): Agent {
    const id = randomUUID()
    const modelId = input.modelId ?? this.models[0]!.id
    this.#model(modelId)
    this.#run('INSERT INTO agents (id, name, intro, instructions, model_id, demo, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id, input.name ?? this.#freeName(), input.intro ?? '', input.instructions ?? '', modelId, demo, Date.now())
    return this.agent(id)
  }

  updateAgent(id: string, { expectedVersion, ...input }: AgentInput & { expectedVersion: number }): Agent {
    return this.#tx(() => {
      const agent = this.agent(id)
      if (agent.version !== expectedVersion) throw new AppError(409, 'version_conflict', '资料已在别处改动，请先载入最新内容')
      const next = { ...agent, ...Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) } as Agent
      if (next.modelId !== agent.modelId) this.#model(next.modelId)
      this.#run('UPDATE agents SET name = ?, intro = ?, instructions = ?, model_id = ?, version = version + 1 WHERE id = ?', next.name, next.intro, next.instructions, next.modelId, id)
      if (next.name !== agent.name || next.intro !== agent.intro) {
        this.#run('UPDATE rooms SET state_version = state_version + 1 WHERE id IN (SELECT room_id FROM room_members WHERE agent_id = ?)', id)
      }
      return this.agent(id)
    })
  }

  /** 主干和分支一并删除，发言保留署名。旧版本的讨论还引用着这位成员，所以只清空资料，不删除这一行。 */
  deleteAgent(id: string): void {
    this.#tx(() => {
      this.agent(id)
      this.#run('UPDATE rooms SET state_version = state_version + 1 WHERE id IN (SELECT room_id FROM room_members WHERE agent_id = ?)', id)
      this.#run('UPDATE posts SET agent_id = NULL WHERE agent_id = ?', id)
      for (const table of ['room_members', 'segments', 'forks']) this.#run(`DELETE FROM ${table} WHERE agent_id = ?`, id)
      this.#run(`UPDATE agents SET intro = '', instructions = '', deleted_at = ? WHERE id = ?`, Date.now(), id)
    })
    this.#purge()
  }

  #freeName(): string {
    const names = new Set(this.agents().map((agent) => agent.name))
    for (let index = 1; ; index++) if (!names.has(`成员${index}`)) return `成员${index}`
  }
  #model(id: string): ModelProfile {
    const model = this.models.find((item) => item.id === id)
    if (!model) throw new AppError(409, 'unknown_model', '这位成员的模型目前不可用，请到成员页改选')
    return model
  }
  modelOf(agent: Agent): ModelProfile { return this.#model(agent.modelId) }

  // ---- 首次使用某个供应商前的确认 ----

  consent(provider: string, disclosure: string): void {
    const known = [...this.models, ...(this.decider ? [this.decider] : [])].some((item) => item.provider === provider && item.disclosure?.version === disclosure)
    if (!known) throw new AppError(409, 'disclosure_changed', '说明已更新，请重新确认')
    this.#run('INSERT OR IGNORE INTO provider_consents (provider, disclosure, at) VALUES (?, ?, ?)', provider, disclosure, Date.now())
  }
  /** 可以把这位成员的记忆发给 TA 现在用的模型吗。 */
  consented(agent: Agent): boolean {
    try { this.requireConsent([this.modelOf(agent)]); return true } catch { return false }
  }
  requireConsent(models: readonly ModelProfile[]): void {
    for (const { provider, disclosure } of models) {
      if (disclosure && !this.#get('SELECT 1 FROM provider_consents WHERE provider = ? AND disclosure = ?', provider, disclosure.version)) {
        throw new AppError(409, 'consent_required', `首次使用 ${provider} 前请先确认`, { provider, disclosure })
      }
    }
  }

  // ---- 讨论 ----

  rooms(): (Room & { memberIds: string[]; working: number; lastAt: number })[] {
    const members = Map.groupBy(this.#all<{ roomId: string; agentId: string }>('SELECT room_id AS roomId, agent_id AS agentId FROM room_members ORDER BY joined_at, rowid'), (item) => item.roomId)
    return this.#all<Room & { working: number; lastAt: number }>(`SELECT ${ROOM},
      EXISTS (SELECT 1 FROM rounds WHERE room_id = rooms.id AND status = 'active') AS working,
      coalesce((SELECT max(created_at) FROM posts WHERE room_id = rooms.id), created_at) AS lastAt
      FROM rooms ORDER BY lastAt DESC, rowid DESC`).map((room) => ({ ...room, memberIds: (members.get(room.id) ?? []).map((item) => item.agentId) }))
  }
  room(id: string): Room {
    const room = this.#get<Room>(`SELECT ${ROOM} FROM rooms WHERE id = ?`, id)
    if (!room) throw new AppError(404, 'room_not_found', '找不到这个讨论')
    return room
  }
  members(roomId: string): Agent[] {
    return this.#all(`SELECT ${AGENT} FROM agents JOIN room_members ON agent_id = id WHERE room_id = ? ORDER BY joined_at, room_members.rowid`, roomId)
  }
  posts(roomId: string): Post[] { return this.#all(`SELECT ${POST} FROM posts WHERE room_id = ? ORDER BY seq`, roomId) }
  facts(roomId: string): Fact[] { return this.#all('SELECT id, text, fixed FROM facts WHERE room_id = ? ORDER BY created_at, rowid', roomId) }

  detail(id: string) {
    const rounds = this.#all<Round & { scores: string }>(`SELECT ${ROUND}, scores FROM rounds WHERE room_id = ? ORDER BY created_at, rowid`, id)
    return {
      ...this.room(id), members: this.members(id), posts: this.posts(id), facts: this.facts(id),
      rounds: rounds.map((round) => ({ ...round, scores: JSON.parse(round.scores) as Record<string, number> })),
      forks: this.#all<Fork>(`SELECT ${FORK} FROM forks WHERE room_id = ? ORDER BY created_at, rowid`, id),
      branches: this.#all<{ id: string; title: string; parentSeq: number }>('SELECT id, title, parent_seq AS parentSeq FROM rooms WHERE parent_id = ? ORDER BY created_at', id),
    }
  }

  createRoom(input: { title: string; notice?: string; members: (AgentInput & { agentId?: string })[] }, demo = 0): Room {
    return this.#tx(() => {
      const id = randomUUID()
      this.#run('INSERT INTO rooms (id, title, notice, demo, created_at) VALUES (?, ?, ?, ?, ?)', id, input.title, input.notice ?? '', demo, Date.now())
      for (const member of input.members) this.join(id, member)
      return this.room(id)
    })
  }

  join(roomId: string, { agentId, ...input }: AgentInput & { agentId?: string }): Agent {
    return this.#tx(() => {
      const { demo } = this.room(roomId)
      // 在示例里新请的成员也属于示例，随示例一起删除。
      const agent = agentId === undefined ? this.createAgent(input, demo) : this.agent(agentId)
      if (this.members(roomId).some((item) => item.id === agent.id)) throw new AppError(409, 'already_member', `${agent.name}已经在这个讨论里`)
      this.#run('INSERT INTO room_members (room_id, agent_id, joined_at) VALUES (?, ?, ?)', roomId, agent.id, Date.now())
      this.#touch(roomId)
      return agent
    })
  }
  leave(roomId: string, agentId: string): void {
    this.#tx(() => {
      this.#run('DELETE FROM room_members WHERE room_id = ? AND agent_id = ?', roomId, agentId)
      this.#touch(roomId)
    })
  }

  updateRoom(id: string, input: { title?: string; notice?: string }): Room {
    return this.#tx(() => {
      const room = this.room(id)
      this.#run('UPDATE rooms SET title = ?, notice = ? WHERE id = ?', input.title ?? room.title, input.notice ?? room.notice, id)
      if (input.notice !== undefined && input.notice !== room.notice) this.#touch(id)
      return this.room(id)
    })
  }

  /** 成员在这个讨论里的经历一并删除。整理过的笔记里可能还有，由页面提醒。 */
  deleteRoom(id: string): void {
    this.#tx(() => {
      const { parentId, parentSeq } = this.room(id)
      // 从这里分出去的讨论（包括再分出去的）带着同样的发言，读过这些的记忆就要删了，让成员在那边重新读一遍。
      this.#run(`WITH RECURSIVE below(id) AS (SELECT id FROM rooms WHERE parent_id = ?1 UNION SELECT rooms.id FROM rooms JOIN below ON parent_id = below.id)
        UPDATE room_members SET read_seq = 0, seen_state = 0 WHERE room_id IN below AND agent_id IN (SELECT agent_id FROM segments WHERE room_id = ?1)`, id)
      this.#run('UPDATE rooms SET parent_id = ?, parent_seq = min(parent_seq, ?) WHERE parent_id = ?', parentId, parentSeq, id)
      for (const { agentId } of this.#all<{ agentId: string }>('SELECT DISTINCT agent_id AS agentId FROM segments WHERE room_id = ?', id)) this.#expire(agentId)
      this.#run('DELETE FROM segments WHERE room_id = ?', id)
      this.#run('DELETE FROM posts WHERE room_id = ?', id)
      this.#run('DELETE FROM rooms WHERE id = ?', id)
    })
    this.#purge()
  }

  /** 回到 TA 当时没开口的地方，另开一个讨论让 TA 说。原来的讨论不受影响。同一编号重复提交返回原来那一轮。 */
  branchAtFork(forkId: string, operationId: string): Round {
    return this.#tx(() => {
      const fork = this.fork(forkId)
      if (!fork?.roomId || fork.kind !== 'judge') throw new AppError(404, 'fork_not_found', '找不到这个想法')
      const known = this.#get<{ id: string }>('SELECT rounds.id FROM rounds JOIN rooms ON rooms.id = rounds.room_id WHERE rooms.parent_id = ? AND rounds.operation_id = ?', fork.roomId, operationId)
      if (known) return this.round(known.id)
      const agent = this.agent(fork.agentId)
      const room = this.branchRoom(fork.roomId, fork.uptoSeq, `${[...this.room(fork.roomId).title].slice(0, 80).join('')} · 如果${agent.name}说了`)
      return this.#open(room.id, operationId, fork.agentId, fork.point || fork.thought || '没有特别的想法', () => fork.uptoSeq)
    })
  }

  /** 从某条发言另开一个讨论。之前的发言和公共状态带过去，成员读过的不用重读。 */
  branchRoom(id: string, seq: number, title: string): Room {
    return this.#tx(() => {
      const source = this.room(id)
      if (!this.#get('SELECT 1 FROM posts WHERE room_id = ? AND seq = ?', id, seq)) throw new AppError(404, 'post_not_found', '找不到这条发言')
      const next = randomUUID()
      const now = Date.now()
      // 原来的讨论还没整理进公共记录的发言，在这边也留着待整理。
      const { recorded } = this.#get<{ recorded: number }>('SELECT recorded_seq AS recorded FROM rooms WHERE id = ?', id)!
      // 公共记录已经包含分出位置之后的事时，不带自动记的，由带过来的发言重新整理。
      const later = recorded > seq
      const until = this.posts(id).find((item) => item.seq > seq)?.createdAt ?? now
      this.#run('INSERT INTO rooms (id, title, notice, parent_id, parent_seq, recorded_seq, demo, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        next, title, source.notice, id, seq, later ? 0 : recorded, source.demo, now)
      for (const post of this.posts(id).filter((item) => item.seq <= seq)) {
        this.#run('INSERT INTO posts (id, room_id, seq, agent_id, author, kind, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          randomUUID(), next, post.seq, post.agentId, post.author, post.kind, post.text, post.createdAt)
      }
      const facts = this.#all<Fact>('SELECT id, text, fixed FROM facts WHERE room_id = ? AND (fixed = 0 AND ? = 0 OR fixed = 1 AND created_at <= ?) ORDER BY created_at, rowid', id, Number(later), until)
      for (const fact of facts) this.#run('INSERT INTO facts (id, room_id, text, fixed, created_at) VALUES (?, ?, ?, ?, ?)', randomUUID(), next, fact.text, fact.fixed, now)
      this.#run('INSERT INTO room_members (room_id, agent_id, read_seq, joined_at) SELECT ?, agent_id, min(read_seq, ?), joined_at FROM room_members WHERE room_id = ? ORDER BY rowid', next, seq, id)
      return this.room(next)
    })
  }

  addFact(roomId: string, text: string, fixed = 1): Fact {
    return this.#tx(() => {
      this.room(roomId)
      const id = randomUUID()
      this.#run('INSERT INTO facts (id, room_id, text, fixed, created_at) VALUES (?, ?, ?, ?, ?)', id, roomId, text, fixed, Date.now())
      this.#touch(roomId)
      return { id, text, fixed }
    })
  }
  deleteFact(id: string): void {
    this.#tx(() => {
      const fact = this.#get<{ roomId: string }>('SELECT room_id AS roomId FROM facts WHERE id = ?', id)
      if (!fact) return
      this.#run('DELETE FROM facts WHERE id = ?', id)
      this.#touch(fact.roomId)
    })
    this.#purge()
  }
  #touch(roomId: string): void { this.#run('UPDATE rooms SET state_version = state_version + 1 WHERE id = ?', roomId) }

  /** 还没整理进公共记录的发言。没有成员说过话就不必整理。 */
  unrecorded(roomId: string): (RecordRequest & { upto: number }) | null {
    const room = this.#get<{ notice: string; recorded: number }>('SELECT notice, recorded_seq AS recorded FROM rooms WHERE id = ?', roomId)
    const posts = room && this.posts(roomId).filter((item) => item.seq > room.recorded)
    if (!room || !posts || posts.length === 0) return null
    return { notice: room.notice, facts: this.facts(roomId).map((item) => ({ ...item, fixed: item.fixed === 1 })), lines: posts.map(toLine), upto: posts.at(-1)!.seq }
  }
  saveRecord(roomId: string, upto: number, { add, drop }: { add: string[]; drop: string[] }): void {
    this.#tx(() => {
      if (!this.#get('SELECT 1 FROM rooms WHERE id = ?', roomId)) return
      this.#run('UPDATE rooms SET recorded_seq = max(recorded_seq, ?) WHERE id = ?', upto, roomId)
      for (const id of drop) this.deleteFact(id)
      for (const text of add) this.addFact(roomId, text, 0)
    })
  }

  // ---- 一轮 ----

  /** 用户说一句话。同一编号重复提交返回原来那一轮。 */
  say(roomId: string, input: { operationId: string; text: string; targetId?: string; wide?: boolean }): Round {
    return this.#open(roomId, input.operationId, input.targetId, '', () => this.#post(roomId, { text: input.text }), input.wide ? 1 : 0)
  }
  /** 上一轮没成功时，对同一句话重来。 */
  retry(roomId: string, operationId: string): Round {
    const last = this.#get<Round>(`SELECT ${ROUND} FROM rounds WHERE room_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`, roomId)
    if (!last) throw new AppError(409, 'nothing_to_retry', '没有可以重来的一轮')
    const target = this.members(roomId).some((item) => item.id === last.targetId) ? last.targetId! : undefined
    return this.#open(roomId, operationId, target, last.nudge, () => last.afterSeq, last.wide)
  }
  /** 把一支没开口的捡回来，让 TA 说。 */
  pick(forkId: string, operationId: string): Round {
    const fork = this.#get<Fork>(`SELECT ${FORK} FROM forks WHERE id = ?`, forkId)
    if (!fork?.roomId || fork.kind !== 'judge') throw new AppError(404, 'fork_not_found', '找不到这个想法')
    const roomId = fork.roomId
    return this.#open(roomId, operationId, fork.agentId, fork.point || fork.thought || '没有特别的想法', () => this.#lastSeq(roomId))
  }

  #open(roomId: string, operationId: string, targetId: string | undefined, nudge: string, begin: () => number, wide = 0): Round {
    return this.#tx(() => {
      this.room(roomId)
      const known = this.submitted(roomId, operationId)
      if (known) return known
      const members = this.members(roomId)
      if (members.length === 0) throw new AppError(409, 'no_members', '先邀请一位成员')
      if (targetId !== undefined && !members.some((item) => item.id === targetId)) throw new AppError(409, 'not_a_member', '这位成员不在讨论里')
      this.requireConsent([...members.map((item) => this.modelOf(item)), ...(this.decider && members.length > 1 && targetId === undefined ? [this.decider] : [])])
      if (wide && targetId === undefined && members.length > 1) throw new AppError(409, 'target_required', '先选一位成员，再请 TA 多想几种')
      this.#run(`UPDATE rounds SET status = 'stopped', reason = 'superseded' WHERE room_id = ? AND status = 'active'`, roomId)
      // 讨论往前走了，没挑的几支不能再直接发出来，内容仍然看得到。
      this.#run(`UPDATE forks SET status = 'dropped' WHERE room_id = ? AND status = 'offered'`, roomId)
      const id = randomUUID()
      const target = targetId ?? (members.length === 1 ? members[0]!.id : null)
      this.#run(`INSERT INTO rounds (id, room_id, operation_id, after_seq, target_id, nudge, wide, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
        id, roomId, operationId, begin(), target, nudge, wide, Date.now())
      return this.round(id)
    })
  }
  /** 同一编号是否已经提交过。 */
  submitted(roomId: string, operationId: string): Round | undefined {
    return this.#get(`SELECT ${ROUND} FROM rounds WHERE room_id = ? AND operation_id = ?`, roomId, operationId)
  }
  round(id: string): Round {
    const round = this.#get<Round>(`SELECT ${ROUND} FROM rounds WHERE id = ?`, id)
    if (!round) throw new AppError(404, 'round_not_found', '找不到这一轮')
    return round
  }
  finishRound(id: string, status: 'done' | 'failed' | 'stopped', reason = ''): void {
    this.#run(`UPDATE rounds SET status = ?, reason = ? WHERE id = ? AND status = 'active'`, status, reason, id)
  }
  saveScores(id: string, scores: Record<string, number>): void { this.#run('UPDATE rounds SET scores = ? WHERE id = ?', JSON.stringify(scores), id) }

  #lastSeq(roomId: string): number { return this.#get<{ seq: number }>('SELECT coalesce(max(seq), 0) AS seq FROM posts WHERE room_id = ?', roomId)!.seq }
  #post(roomId: string, { text, agent, kind = 'chat', forkId = null }: { text: string; agent?: Agent; kind?: Post['kind']; forkId?: string | null }): number {
    const seq = this.#lastSeq(roomId) + 1
    this.#run('INSERT INTO posts (id, room_id, seq, agent_id, author, kind, text, fork_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      randomUUID(), roomId, seq, agent?.id ?? null, agent?.name ?? null, kind, text, forkId, Date.now())
    return seq
  }
  hostPost(roomId: string, text: string): void { this.#post(roomId, { text, kind: 'host' }) }

  // ---- 主干和分支 ----

  trunk(agentId: string): SegmentRow[] {
    return this.#all(`SELECT ${SEGMENT} FROM segments WHERE agent_id = ? AND folded_into IS NULL ORDER BY position`, agentId)
  }
  #head(agentId: string): number { return this.#get<{ head: number }>('SELECT coalesce(max(position), 0) AS head FROM segments WHERE agent_id = ?', agentId)!.head }

  #cursor(roomId: string, agentId: string) {
    return this.#get<{ readSeq: number; seenState: number }>('SELECT read_seq AS readSeq, seen_state AS seenState FROM room_members WHERE room_id = ? AND agent_id = ?', roomId, agentId)
  }
  #seen(roomId: string, agentId: string, seq: number, state: number): void {
    this.#run('UPDATE room_members SET read_seq = ?, seen_state = ? WHERE room_id = ? AND agent_id = ?', seq, state, roomId, agentId)
  }
  /** TA 在这个讨论里还没并入主干的内容。 */
  read(roomId: string, agentId: string, ask: Ask): Reading & { fresh: number } {
    return this.#tx(() => {
      const room = this.#get<Room & { state: number }>(`SELECT ${ROOM}, state_version AS state FROM rooms WHERE id = ?`, roomId)!
      const member = this.#cursor(roomId, agentId)
      if (!member) throw new AppError(409, 'not_a_member', '这位成员不在讨论里')
      const { text } = wake({
        room: {
          title: room.title, notice: room.notice, facts: this.facts(roomId).map((item) => item.text),
          others: this.members(roomId).filter((item) => item.id !== agentId),
        },
        changed: member.seenState !== room.state,
        // 自己在这里说的已经在主干里；从别的讨论带过来的，原来那段记忆可能已经删了。
        unread: this.posts(roomId).filter((item) => item.seq > member.readSeq && (item.agentId !== agentId || item.forkId === null)).map(toLine),
      })
      const parent = member.seenState === 0 && room.parentId ? this.#get<{ title: string }>('SELECT title FROM rooms WHERE id = ?', room.parentId)?.title : undefined
      return {
        input: `${text}${parent ? `\n（这个讨论从「${parent}」分出来，那边之后说的话不属于这里。）` : ''}\n\n${askOf(ask)}`,
        upto: this.#lastSeq(roomId), state: room.state, fresh: estimateTokens(text),
      }
    })
  }

  startFork(input: { agentId: string; kind: Fork['kind']; roomId?: string; roundId?: string; upto?: number; angle?: string }): string {
    const id = randomUUID()
    this.#run(`INSERT INTO forks (id, agent_id, room_id, round_id, kind, base, upto_seq, angle, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)`,
      id, input.agentId, input.roomId ?? null, input.roundId ?? null, input.kind, this.#head(input.agentId), input.upto ?? 0, input.angle ?? '', Date.now())
    return id
  }
  #endFork(id: string, status: Fork['status'], usage: Usage | null, error = ''): void {
    this.#run('UPDATE forks SET status = ?, error = ?, input_tokens = ?, cached_tokens = ?, output_tokens = ?, finished_at = ? WHERE id = ?',
      status, error, usage?.input ?? null, usage?.cached ?? null, usage?.output ?? null, Date.now(), id)
  }
  dropFork(id: string, status: 'dropped' | 'failed', usage: Usage | null = null, error = ''): void { this.#endFork(id, status, usage, error) }

  /** reading 是判断时读到的内容，raw 是 TA 当时的输出，攒多了就把这一支也并回主干。这一支已经作废时返回 false。 */
  finishJudgement(id: string, judgement: Judgement, usage: Usage | null, reading?: Reading & { fresh: number }, raw = ''): boolean {
    return this.#tx(() => {
      const fork = this.#get<Fork>(`SELECT ${FORK} FROM forks WHERE id = ?`, id)
      if (fork?.status !== 'running') return false
      // 只认 TA 真的参加过、又不是眼前这个的讨论。
      const source = judgement.source === '' ? undefined : this.#get<{ id: string }>(
        'SELECT rooms.id FROM rooms JOIN room_members ON room_id = rooms.id WHERE agent_id = ? AND title = ? AND rooms.id <> ? ORDER BY rooms.created_at DESC LIMIT 1',
        fork.agentId, judgement.source.replace(/^「|」$/g, ''), fork.roomId)
      this.#run('UPDATE forks SET thought = ?, hold = ?, fact = ?, point = ?, weight = ?, source_room_id = ? WHERE id = ?', judgement.thought, judgement.hold, judgement.fact, judgement.point, judgement.weight, source?.id ?? null, id)
      this.#endFork(id, judgement.speak ? 'raised' : 'quiet', usage)
      const cursor = fork.roomId ? this.#cursor(fork.roomId, fork.agentId) : undefined
      if (judgement.speak || !reading || reading.fresh < ABSORB || !cursor || cursor.readSeq > reading.upto) return true
      this.#append(fork.agentId, fork.base, fork.roomId, id, reading.input, raw)
      this.#seen(fork.roomId!, fork.agentId, reading.upto, reading.state)
      this.#run('UPDATE forks SET absorbed = 1 WHERE id = ?', id)
      return true
    })
  }
  fork(id: string): Fork | undefined { return this.#get(`SELECT ${FORK} FROM forks WHERE id = ?`, id) }

  /** 开口了：发到讨论里，并把这一支接到主干末尾。别的讨论先并回过也没关系，内容接在它后面。 */
  merge(forkId: string, roundId: string, agentId: string, reading: Reading, text: string, usage: Usage | null, options: { cut?: boolean; sourceRoomId?: string | null } = {}): boolean {
    return this.#tx(() => {
      const round = this.#get<Round>(`SELECT ${ROUND} FROM rounds WHERE id = ?`, roundId)
      const agent = this.agents().find((item) => item.id === agentId)
      if (!round || !agent || !this.members(round.roomId).some((item) => item.id === agentId)) return false
      if (!['running', 'offered'].includes(this.fork(forkId)!.status)) return false
      const seq = this.#post(round.roomId, { text, agent, kind: options.cut ? 'partial' : 'chat', forkId })
      this.#append(agentId, this.fork(forkId)!.base, round.roomId, forkId, reading.input, options.cut ? `${text}\n（说到这里被打断）` : text)
      this.#seen(round.roomId, agentId, seq === reading.upto + 1 ? seq : reading.upto, reading.state)
      if (options.sourceRoomId) this.#run('UPDATE forks SET source_room_id = ? WHERE id = ?', options.sourceRoomId, forkId)
      this.#endFork(forkId, 'merged', usage)
      return true
    })
  }
  /** 接到主干末尾。分出以后主干又长了的，注明当时还没看到。 */
  #append(agentId: string, base: number, roomId: string | null, forkId: string | null, input: string, output: string): void {
    const head = this.#head(agentId)
    this.#run(`INSERT INTO segments (id, agent_id, position, kind, room_id, fork_id, input, output, created_at) VALUES (?, ?, ?, 'talk', ?, ?, ?, ?, ?)`,
      randomUUID(), agentId, head + 1, roomId, forkId, (head > base ? PARALLEL : '') + input, output, Date.now())
  }

  /** 写好了一支，先不发，等用户挑。 */
  offer(forkId: string, reading: Reading, draft: string, usage: Usage | null): void {
    this.#tx(() => {
      // 写完之前用户已经挑了别的，或讨论已经往前走了，只留下内容。
      const { roundId, status } = this.fork(forkId) ?? {}
      const settled = !roundId || status !== 'running' || this.round(roundId).status !== 'active' || !!this.#get(`SELECT 1 FROM forks WHERE round_id = ? AND status = 'merged'`, roundId)
      this.#run('UPDATE forks SET draft = ?, reading = ? WHERE id = ?', draft, JSON.stringify(reading), forkId)
      this.#endFork(forkId, settled ? 'dropped' : 'offered', usage)
    })
  }
  /** 用户挑中一支：并回主干并发出来，其余的丢掉。 */
  choose(forkId: string): void {
    this.#tx(() => {
      const fork = this.fork(forkId)
      if (fork?.status !== 'offered' || !fork.roundId || !fork.roomId) throw new AppError(409, 'fork_expired', '讨论已经往前走了，这一支不能再直接发出来')
      const { reading } = this.#get<{ reading: string }>('SELECT reading FROM forks WHERE id = ?', forkId)!
      const usage = fork.input === null ? null : { input: fork.input, output: fork.output ?? 0, ...(fork.cached === null ? {} : { cached: fork.cached }) }
      if (!this.merge(forkId, fork.roundId, fork.agentId, JSON.parse(reading) as Reading, fork.draft, usage)) throw new AppError(409, 'not_a_member', '这位成员已经不在讨论里')
      this.#run(`UPDATE forks SET status = 'dropped' WHERE round_id = ? AND status = 'offered'`, fork.roundId)
    })
  }

  /** 用笔记取代 ids 这几段。笔记排在它们的位置，之后并回的内容不受影响。 */
  fold(forkId: string, agentId: string, ids: readonly string[], input: string, note: string, usage: Usage | null): void {
    this.#tx(() => {
      const current = this.trunk(agentId)
      // 整理期间有段落被忘掉，笔记里可能还有它，作废重来。
      if (!ids.every((id) => current.some((item) => item.id === id))) return this.#endFork(forkId, 'dropped', usage)
      const last = current.find((item) => item.id === ids.at(-1))!
      const id = randomUUID()
      this.#run('INSERT INTO segments (id, agent_id, position, kind, fork_id, input, output, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', id, agentId, last.position, 'note', forkId, input, note, Date.now())
      for (const old of ids) this.#run('UPDATE segments SET folded_into = ? WHERE id = ?', id, old)
      this.#endFork(forkId, 'merged', usage)
    })
  }

  /** 删除后清空预写日志，配合 secure_delete，使正文不再留在数据库文件里。 */
  #purge(): void { if (!this.#db.isTransaction) this.#db.exec('PRAGMA wal_checkpoint(TRUNCATE)') }

  /** TA 的记忆被删掉一部分时，还没并回的几支可能带着删掉的内容，都作废。整理记忆的一支另有检查。 */
  #expire(agentId: string): void {
    this.#run(`UPDATE forks SET status = 'dropped' WHERE agent_id = ? AND kind <> 'fold' AND (status IN ('running', 'offered')
      OR status = 'raised' AND round_id IN (SELECT id FROM rounds WHERE status = 'active'))`, agentId)
  }

  /** 忘掉一段。整理成笔记的，连同原来的段落一起忘掉。 */
  forget(segmentId: string): void {
    this.#tx(() => {
      const segment = this.#get<{ agentId: string }>('SELECT agent_id AS agentId FROM segments WHERE id = ? AND folded_into IS NULL', segmentId)
      if (!segment) throw new AppError(404, 'segment_not_found', '找不到这段记忆，可能已经整理过')
      this.#expire(segment.agentId)
      this.#run('DELETE FROM segments WHERE id = ?', segmentId)
    })
    this.#purge()
  }

  tree(agentId: string) {
    this.agent(agentId)
    const forks = this.#all<Fork>(`SELECT * FROM (SELECT ${FORK} FROM forks WHERE agent_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ${TREE_LIMIT}) ORDER BY createdAt`, agentId)
    const total = this.#get<{ input: number; cached: number; forks: number; quiet: number }>(`SELECT coalesce(sum(input_tokens), 0) AS input, coalesce(sum(cached_tokens), 0) AS cached,
      count(*) AS forks, coalesce(sum(kind = 'judge' AND status = 'quiet'), 0) AS quiet FROM forks WHERE agent_id = ?`, agentId)!
    const trunk = this.trunk(agentId)
    return {
      forks, total, size: trunk.reduce((sum, item) => sum + estimateTokens(item.input) + estimateTokens(item.output), 0),
      segments: this.#all<SegmentRow>(`SELECT ${SEGMENT} FROM segments WHERE agent_id = ? ORDER BY position, kind = 'note'`, agentId),
    }
  }

  // ---- 示例 ----

  /** 示例用单独的成员，不会把编的事放进用户自己成员的主干。 */
  createDemo(): Room {
    return this.#tx(() => {
      const existing = this.#get<Room>(`SELECT ${ROOM} FROM rooms WHERE demo = 1 AND parent_id IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1`)
      if (existing) return existing
      const team = new Map(DEMO_MEMBERS.map((member) => [member.name, this.createAgent(member, 1)]))
      let room!: Room
      for (const { title, notice, members, lines } of DEMO_ROOMS) {
        room = this.createRoom({ title, notice, members: members.map((name) => ({ agentId: team.get(name)!.id })) }, 1)
        for (const { by, text } of lines) {
          if (by === null) { this.#post(room.id, { text }); continue }
          const agent = team.get(by)!
          const reading = this.read(room.id, agent.id, { do: 'speak', why: '' })
          const round = randomUUID()
          this.#run(`INSERT INTO rounds (id, room_id, operation_id, after_seq, status, created_at) VALUES (?, ?, ?, ?, 'done', ?)`, round, room.id, round, reading.upto, Date.now())
          this.merge(this.startFork({ agentId: agent.id, kind: 'speak', roomId: room.id, roundId: round, upto: reading.upto }), round, agent.id, reading, text, null)
        }
        this.#run('UPDATE rooms SET recorded_seq = ? WHERE id = ?', this.#lastSeq(room.id), room.id)
      }
      return room
    })
  }
  deleteDemo(): void {
    this.#tx(() => {
      for (const { id } of this.#all<{ id: string }>('SELECT id FROM rooms WHERE demo = 1')) this.deleteRoom(id)
      for (const agent of this.agents()) if (agent.demo === 1) this.deleteAgent(agent.id)
    })
    this.#purge()
  }
}

export const toLine = ({ author, kind, text }: Post): Line => ({ author, host: kind === 'host', cut: kind === 'partial', text })
