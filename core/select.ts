import { estimateTokens } from './text.ts'

/**
 * 在预算内挑选要带入的经验。放得下就全部带入；放不下时，优先取与当前问题字面相关的，其次取较新的。
 * items 须按从旧到新排列。返回值保持原有顺序。
 */
export function selectExperiences<T extends { text: string; condition: string }>(items: readonly T[], context: string, budget: number): T[] {
  const words = grams(context)
  const ranked = items
    .map((item, index) => {
      return { item, index, score: overlap(words, `${item.condition}\n${item.text}`).score }
    })
    .sort((a, b) => b.score - a.score || b.index - a.index)
  const chosen = new Set<number>()
  let left = budget
  for (const { item, index } of ranked) {
    const cost = estimateTokens(item.condition + item.text)
    if (cost > left) continue
    left -= cost
    chosen.add(index)
  }
  return items.filter((_, index) => chosen.has(index))
}

/** 两段文字的字面重合。shared 是共有的词数，score 按长度折算，便于互相比较。 */
export function overlap(words: Set<string>, text: string): { shared: number; score: number } {
  const own = grams(text)
  let shared = 0
  for (const word of own) if (words.has(word)) shared++
  return { shared, score: own.size === 0 ? 0 : shared / Math.sqrt(own.size) }
}

/** 中文按相邻两字、西文按单词切分，足以判断字面相关，不需要分词库。 */
export function grams(text: string): Set<string> {
  const result = new Set<string>()
  for (const run of text.toLowerCase().match(/[a-z0-9]+|\p{Script=Han}+/gu) ?? []) {
    if (/^[a-z0-9]/.test(run)) result.add(run)
    else for (let index = 0; index + 2 <= run.length; index++) result.add(run.slice(index, index + 2))
  }
  return result
}
