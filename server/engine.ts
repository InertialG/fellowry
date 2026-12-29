import { accept, next, settle, MAX_REPLIES, type Turn as Progress } from '../core/controller.ts'
import type { DecideRequest } from '../core/decide.ts'
import { acceptRecord, toRecord } from '../core/record.ts'
import { parseJson, recent } from '../core/text.ts'
import { acceptJudgement, ANGLES, askOf, branch, foldable, SILENT, type Ask, type ChatMessage } from '../core/trunk.ts'
import type { Live } from './live.ts'
import { ProviderError, type Call, type Provider, type Usage } from './provider.ts'
import { toLine, type Agent, type Round, type Store } from './store.ts'

const TIMEOUTS: Record<Call['kind'], number> = { speak: 180_000, judge: 15_000, decide: 12_000, record: 30_000, fold: 120_000 }
const DECIDE_BUDGET = 6000

type Failure = { error: string; usage: Usage | null }
type Result = { text: string; usage: Usage | null }
/** 正在生成的正文，页面中途打开时补发。 */
type Draft = { roomId: string; agentId: string; text: string }

/**
 * 一轮怎么走：用户说话后，两路同时开始，互不等待。
 * 会控只看公开状态，决定请谁、问用户还是停；在场的每位成员从自己的主干分一支，判断要不要开口。
 */
export class Engine {
  readonly #store: Store
  readonly #provider: Provider
  readonly #live: Live | null
  readonly #timeouts: Record<Call['kind'], number>
  readonly #rounds = new Map<string, { round: Round; control: AbortController; done: Promise<void> }>()
  readonly #drafts = new Map<string, Draft>()
  /** 把某个讨论里说到一半的内容立刻发出去。 */
  readonly #flush = new Map<string, () => void>()
  readonly #folding = new Set<string>()
  /** 每个讨论最近一次整理公共记录。 */
  readonly #recording = new Map<string, Promise<void>>()
  #closed = false

  constructor(store: Store, provider: Provider, live: Live | null = null, timeouts: Partial<Record<Call['kind'], number>> = {}) {
    this.#store = store
    this.#provider = provider
    this.#live = live
    this.#timeouts = { ...TIMEOUTS, ...timeouts }
  }

  drafts() { return [...this.#drafts].map(([runId, { text }]) => ({ runId, text })) }
  /** 等所有进行中的轮次结束，测试用。 */
  async idle(): Promise<void> { while (this.#rounds.size > 0) await Promise.all([...this.#rounds.values()].map((item) => item.done)) }

  start(round: Round): Round {
    if (round.status !== 'active' || this.#closed || this.#rounds.get(round.roomId)?.round.id === round.id) return round
    this.stop(round.roomId, '')
    const control = new AbortController()
    const done = this.#play(round, control.signal)
      .catch((error: unknown) => {
        // 日志不带正文。
        console.error(`一轮执行异常：${error instanceof Error ? error.stack : 'unknown'}`)
        this.#store.finishRound(round.id, 'failed', 'internal')
      })
      .finally(() => {
        // 新的一轮已经接替时，不动它的登记。
        if (this.#rounds.get(round.roomId)?.round.id === round.id) this.#rounds.delete(round.roomId)
        this.#live?.changed()
      })
    this.#rounds.set(round.roomId, { round, control, done })
    return round
  }

  /** 停下这个讨论正在进行的一轮。已经说出口的部分当场保留，因此会排在用户接下来的话前面。 */
  stop(roomId: string, reason = 'user_stopped'): void {
    const running = this.#rounds.get(roomId)
    if (!running) return
    this.#flush.get(roomId)?.()
    this.#store.finishRound(running.round.id, 'stopped', reason)
    running.control.abort()
    this.#rounds.delete(roomId)
    // 说到一半的也并回了记忆，照样整理。等一下再做：可能是要删掉这个讨论才停的。
    queueMicrotask(() => this.tidy(roomId))
  }

  close(reason = 'server_restarted'): void {
    this.#closed = true
    for (const roomId of [...this.#rounds.keys()]) this.stop(roomId, reason)
  }

  async #play(round: Round, signal: AbortSignal): Promise<void> {
    const store = this.#store
    const { roomId } = round
    const members = store.members(roomId)
    if (round.wide === 1) return this.#widen(round, members.find((item) => item.id === round.targetId)!, signal)
    const hands: { agentId: string; forkId: string; weight: number }[] = []
    const thinking = new Map<string, Promise<void>>()
    const spoken = new Set<string>()
    const quit = new AbortController()
    signal.addEventListener('abort', () => quit.abort(), { once: true })

    // 被点名的直接回答，不必判断。让某位成员说说时，也不打扰其他人。
    if (members.length > 1 && round.nudge === '') {
      for (const agent of members) {
        if (agent.id === round.targetId) continue
        const work = this.#judge(round, agent, quit.signal).then((hand) => {
          if (hand && !spoken.has(agent.id)) {
            hands.push({ agentId: agent.id, ...hand })
            hands.sort((a, b) => b.weight - a.weight)
          }
        }).finally(() => { thinking.delete(agent.id); this.#live?.changed() })
        thinking.set(agent.id, work)
      }
    }
    this.#live?.changed()

    let decisions = 0
    let replies = 0
    let last: Progress['last'] = { kind: 'start' }
    let previous: string | undefined
    let asking = ''
    let reason = ''
    try {
      for (;;) {
        if (signal.aborted) return
        // 一轮当中可能有人进出。刚请来的也算，除非还没确认过 TA 的模型供应商。
        const here = store.members(roomId).filter((item) => store.consented(item))
        const present = here.map((item) => item.id)
        if (present.length === 0) break
        // 举手的依据已经被用户删掉的，不算数。
        for (const item of [...hands]) if (store.fork(item.forkId)?.status !== 'raised') hands.splice(hands.indexOf(item), 1)
        const step = next({
          mode: round.targetId === null ? 'auto' : 'answer', target: round.targetId ?? undefined,
          // 刚说完的那位不紧接着再说。
          candidates: present.filter((id) => id !== previous), replies, decisions, last,
          // 举手之后被移出的不再请。
          hands: hands.map((item) => item.agentId).filter((id) => present.includes(id)), thinking: [...thinking.keys()],
        })
        if (step.do === 'wait') {
          if (step.reason === 'asked_user' && asking) store.hostPost(roomId, asking)
          break
        }
        if (step.do === 'hold') { await Promise.race(thinking.values()); continue }
        if (step.do === 'decide') {
          decisions++
          const action = await this.#decide(round, here.filter((item) => item.id !== previous), replies, decisions === 1, signal)
          if (signal.aborted) return
          const still = store.members(roomId).filter((item) => item.id !== previous && store.consented(item)).map((item) => item.id)
          // 会控想的时候，被请的那位已经移出：从剩下的人里重新请。
          if (action?.action === 'agent' && !still.includes(action.id)) continue
          // 会控出错时不让讨论卡住：先听举手的，还没人说过就请第一位。
          last = { kind: 'decision', action: action ?? (hands.length > 0 || replies > 0 || still.length === 0 ? { action: 'stop', text: '' } : { action: 'agent', id: still[0]!, text: '' }) }
          asking = last.kind === 'decision' && last.action.action === 'user' ? last.action.text : ''
          continue
        }

        const agent = here.find((item) => item.id === step.agentId)!
        const hand = hands.find((item) => item.agentId === agent.id)
        if (hand) hands.splice(hands.indexOf(hand), 1)
        const picked = last.kind === 'decision' && last.action.action === 'agent' && last.action.id === agent.id ? last.action.text : ''
        const point = hand ? store.fork(hand.forkId)?.point ?? '' : ''
        const why = round.nudge ? `你刚才没有开口，想的是：“${round.nudge}”。用户想听你说说。`
          : hand ? `说出你自己想到的这件事：${point}${picked && `（主持人：${picked}）`}`
            : step.agentId === round.targetId && members.length > 1 ? '用户点名请你回答。' : picked
        spoken.add(agent.id)
        const said = await this.#speak(round, agent, why, hand?.forkId, signal)
        if (signal.aborted) return
        if (typeof said === 'object') {
          // 已经有人答过时，后面的人失败不影响这一轮。
          if (replies === 0) return store.finishRound(round.id, 'failed', said.error)
          break
        }
        previous = agent.id
        // 临时决定不说的不算一次发言，但不再请 TA。
        if (said) replies++
        else if (replies === 0 && round.targetId !== null) { reason = 'nothing_to_say'; break }
        last = { kind: 'reply' }
        this.#live?.changed()
        if (replies >= MAX_REPLIES) break
      }
      store.finishRound(round.id, 'done', reason)
    } finally {
      quit.abort()
    }
    this.#live?.changed()
    this.tidy(roomId)
  }

  /** 用户从几支里挑中一支。 */
  choose(forkId: string): void {
    this.#store.choose(forkId)
    const { roomId } = this.#store.fork(forkId)!
    this.tidy(roomId!)
  }

  /** 说完之后：更新公共记录，整理太长的主干。没开口的成员读过的内容也会并回，所以每位都看一下。 */
  tidy(roomId: string): void {
    if (this.#closed) return
    const members = this.#store.members(roomId)
    if (members.length === 0) return
    this.#record(roomId, members[0]!)
    for (const { id } of members) void this.fold(id).catch(() => {})
  }

  /** 从同一处分出几支，各往一个方向想，由用户挑一支并回。前面都在缓存里，多几支很便宜。 */
  async #widen(round: Round, agent: Agent, signal: AbortSignal): Promise<void> {
    const store = this.#store
    const results = await Promise.all(ANGLES.map(async ({ name, why }) => {
      const { messages, reading } = this.#branch(round.roomId, agent, { do: 'speak', why: `这次只是草稿，用户会从几种想法里挑一种。${why}` })
      const forkId = store.startFork({ agentId: agent.id, kind: 'speak', roomId: round.roomId, roundId: round.id, upto: reading.upto, angle: name })
      this.#drafts.set(forkId, { roomId: round.roomId, agentId: agent.id, text: '' })
      this.#live?.changed()
      const result = await this.#call(store.modelOf(agent).model, { kind: 'speak', messages }, signal, (delta) => {
        const draft = this.#drafts.get(forkId)
        if (!draft || signal.aborted) return
        draft.text += delta
        this.#live?.text(forkId, delta)
      })
      this.#drafts.delete(forkId)
      if ('error' in result) store.dropFork(forkId, signal.aborted ? 'dropped' : 'failed', result.usage, signal.aborted ? '' : result.error)
      else if (result.text.trim().startsWith(SILENT)) store.dropFork(forkId, 'dropped', result.usage)
      else store.offer(forkId, reading, result.text, result.usage)
      this.#live?.changed()
      return 'error' in result ? result.error : ''
    }))
    if (!signal.aborted) store.finishRound(round.id, results.every(Boolean) ? 'failed' : 'done', results.every(Boolean) ? results[0] : '')
  }

  /** 从主干分一支判断要不要开口。没开口就丢弃，主干不变。 */
  async #judge(round: Round, agent: Agent, signal: AbortSignal): Promise<{ forkId: string; weight: number } | undefined> {
    const store = this.#store
    const memory = store.trunk(agent.id).filter((item) => item.roomId !== round.roomId)
    const { messages, reading } = this.#branch(round.roomId, agent, { do: 'judge' })
    const forkId = store.startFork({ agentId: agent.id, kind: 'judge', roomId: round.roomId, roundId: round.id, upto: reading.upto })
    const result = await this.#call(store.modelOf(agent).model, { kind: 'judge', messages }, signal)
    if ('error' in result) return void store.dropFork(forkId, signal.aborted ? 'dropped' : 'failed', result.usage, signal.aborted ? '' : result.error)
    const judgement = acceptJudgement(parseJson(result.text), memory)
    if (!judgement) return void store.dropFork(forkId, 'failed', result.usage, 'malformed')
    return store.finishJudgement(forkId, judgement, result.usage, reading, result.text) && judgement.speak ? { forkId, weight: judgement.weight } : undefined
  }

  /** 从主干分一支来说，说完并回。返回有没有说。 */
  async #speak(round: Round, agent: Agent, why: string, handId: string | undefined, signal: AbortSignal): Promise<boolean | Failure> {
    const store = this.#store
    const { messages, reading } = this.#branch(round.roomId, agent, { do: 'speak', why })
    const forkId = store.startFork({ agentId: agent.id, kind: 'speak', roomId: round.roomId, roundId: round.id, upto: reading.upto })
    const draft: Draft = { roomId: round.roomId, agentId: agent.id, text: '' }
    this.#drafts.set(forkId, draft)
    this.#live?.changed()
    let shown = 0
    let flushed = false
    const sourceRoomId = handId === undefined ? null : store.fork(handId)?.sourceRoomId ?? null
    /** 只保留用户已经看到的部分。讨论或成员已不在时不会写入。 */
    const keep = (usage: Usage | null) => shown > 0 && store.merge(forkId, round.id, agent.id, reading, draft.text.trim(), usage, { cut: true, sourceRoomId })
    const flush = () => { this.#drafts.delete(forkId); if (keep(null)) flushed = true }
    this.#flush.set(round.roomId, flush)
    const result = await this.#call(store.modelOf(agent).model, { kind: 'speak', messages }, signal, (delta) => {
      if (signal.aborted) return
      draft.text += delta
      // 可能是在说“不说了”，先不显示。
      if (SILENT.startsWith(draft.text.trim())) return
      this.#live?.text(forkId, draft.text.slice(shown))
      shown = draft.text.length
    })
    this.#drafts.delete(forkId)
    // 被打断时，接替的那一轮可能已经登记了自己的。
    if (this.#flush.get(round.roomId) === flush) this.#flush.delete(round.roomId)
    if (flushed) return true
    if ('error' in result) {
      if (keep(result.usage)) { this.tidy(round.roomId); return result }
      store.dropFork(forkId, signal.aborted ? 'dropped' : 'failed', result.usage, signal.aborted ? '' : result.error)
      return result
    }
    if (result.text.trim().startsWith(SILENT)) {
      store.dropFork(forkId, 'dropped', result.usage)
      return false
    }
    // 说的时候用户删掉了 TA 的一部分记忆，这次的话可能还带着，不发出来，由用户重来。
    if (store.fork(forkId)?.status === 'dropped') return { error: 'memory_changed', usage: result.usage }
    if (!store.merge(forkId, round.id, agent.id, reading, result.text, result.usage, { sourceRoomId })) store.dropFork(forkId, 'dropped', result.usage)
    return true
  }

  #branch(roomId: string, agent: Agent, ask: Ask): { messages: ChatMessage[]; reading: ReturnType<Store['read']> } {
    const reading = this.#store.read(roomId, agent.id, ask)
    return { messages: branch(agent, this.#store.trunk(agent.id), reading.input), reading }
  }

  async #decide(round: Round, candidates: readonly Agent[], replies: number, first: boolean, signal: AbortSignal) {
    // 中途有人被移出，只剩刚说完的那位。
    if (candidates.length === 0) return undefined
    const store = this.#store
    const room = store.room(round.roomId)
    const posts = store.posts(round.roomId)
    const request: DecideRequest = {
      candidates: candidates.map(({ name, intro }, index) => ({ id: `m${index + 1}`, name, intro })),
      background: room.notice, notes: store.facts(round.roomId).map((item) => item.text),
      history: recent(posts.filter((item) => item.seq < round.afterSeq).map(toLine), DECIDE_BUDGET),
      question: posts.find((item) => item.seq === round.afterSeq)?.text ?? '', replies: posts.filter((item) => item.seq > round.afterSeq).map(toLine), remaining: MAX_REPLIES - replies,
    }
    const fallback = store.modelOf(candidates[0]!).model
    for (const model of store.decider ? [store.decider.model, fallback] : [fallback]) {
      const result = await this.#call(model, { kind: 'decide', request }, signal)
      if (signal.aborted) return undefined
      const verdict = 'error' in result ? undefined : accept(parseJson(result.text), request.candidates.map((item) => item.id))
      if (!verdict) continue
      const idOf = (code: string) => candidates[Number(code.slice(1)) - 1]!.id
      if (first) store.saveScores(round.id, Object.fromEntries(verdict.scores.map((item) => [idOf(item.id), item.score])))
      const action = settle(verdict, replies)
      return action.action === 'agent' ? { ...action, id: idOf(action.id) } : action
    }
    return undefined
  }

  /** 同一个讨论一次只整理一份：两份同时进行时，迟到的旧结果会把已经改掉的决定写回来。 */
  #record(roomId: string, agent: Agent): void {
    const work = (this.#recording.get(roomId) ?? Promise.resolve()).then(() => this.#update(roomId, agent)).catch(() => {}).finally(() => {
      if (this.#recording.get(roomId) === work) this.#recording.delete(roomId)
    })
    this.#recording.set(roomId, work)
  }

  /** 一轮结束后更新公共记录。失败就留到下一轮一起整理。 */
  async #update(roomId: string, agent: Agent): Promise<void> {
    const pending = this.#store.unrecorded(roomId)
    if (!pending || this.#closed || !this.#store.consented(agent)) return
    const result = await this.#call(this.#store.modelOf(agent).model, { kind: 'record', messages: toRecord(pending) }, new AbortController().signal)
    const change = 'error' in result ? undefined : acceptRecord(parseJson(result.text), pending.facts)
    if (!change || this.#closed) return
    this.#store.saveRecord(roomId, pending.upto, change)
    this.#live?.changed()
  }

  /** 主干太长时分一支出来整理成笔记。这是唯一会改写主干的地方。返回是否需要整理。 */
  async fold(agentId: string, force = false): Promise<boolean> {
    if (this.#folding.has(agentId) || this.#closed) return false
    const store = this.#store
    const agent = store.agents().find((item) => item.id === agentId)
    if (!agent) return false
    const trunk = store.trunk(agentId)
    const count = foldable(trunk, force)
    // 换过模型后可能还没确认过新的供应商，自动整理就先不做。
    if (!store.consented(agent) || count === 0 || (trunk.length === 1 && trunk[0]!.kind === 'note')) return false
    this.#folding.add(agentId)
    const input = askOf({ do: 'fold' })
    const forkId = store.startFork({ agentId, kind: 'fold' })
    this.#live?.changed()
    try {
      const part = trunk.slice(0, count)
      const result = await this.#call(store.modelOf(agent).model, { kind: 'fold', messages: branch(agent, part, input) }, new AbortController().signal)
      if (this.#closed) return true
      if ('error' in result) store.dropFork(forkId, 'failed', result.usage, result.error)
      else store.fold(forkId, agentId, part.map((item) => item.id), input, result.text, result.usage)
      return true
    } finally {
      this.#folding.delete(agentId)
      this.#live?.changed()
    }
  }

  /** 供应商偶尔会报忙，还没有正文时重试一次。 */
  async #call(model: string, call: Call, signal: AbortSignal, onText?: (delta: string) => void): Promise<Result | Failure> {
    let started = false
    const watch = onText && ((delta: string) => { started = true; onText(delta) })
    for (let attempt = 1; ; attempt++) {
      const result = await this.#attempt(model, call, signal, watch)
      if (!('error' in result) || signal.aborted) return result
      console.error(`${call.kind} 失败：${result.error}`)
      if (attempt > 1 || started || !['provider_busy', 'provider_unreachable'].includes(result.error)) return result
    }
  }

  async #attempt(model: string, call: Call, signal: AbortSignal, onText?: (delta: string) => void): Promise<Result | Failure> {
    const control = new AbortController()
    let give!: (failure: Failure) => void
    // 供应商即使忽略取消信号，也不会拖住后面的步骤。
    const cut = new Promise<Failure>((resolve) => { give = resolve })
    const abort = () => { control.abort(); give({ error: 'aborted', usage: null }) }
    if (signal.aborted) return { error: 'aborted', usage: null }
    signal.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(() => { control.abort(); give({ error: 'timeout', usage: null }) }, this.#timeouts[call.kind])
    try {
      const result = await Promise.race([this.#provider.complete(model, call, control.signal, onText), cut])
      return !('error' in result) && result.text.trim() === '' ? { error: 'empty_reply', usage: result.usage } : result
    } catch (error) {
      return error instanceof ProviderError ? { error: error.failure, usage: error.usage } : { error: 'provider_error', usage: null }
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    }
  }
}
