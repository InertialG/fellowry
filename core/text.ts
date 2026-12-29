/** 粗略估计：ASCII 约 4 字符一个 token，其余按每字符一个。只用于发送前控制长度，实际用量以供应商返回为准。 */
export function estimateTokens(text: string): number {
  let ascii = 0
  let other = 0
  for (const char of text) char.charCodeAt(0) < 128 ? ascii++ : other++
  return Math.ceil(ascii / 4) + other
}

/** 从最近的往前取，合计不超过 budget。至少保留最后一条。 */
export function recent<T extends { text: string }>(items: readonly T[], budget: number): T[] {
  let left = budget
  let start = items.length
  while (start > 0) {
    left -= estimateTokens(items[start - 1]!.text)
    if (left < 0 && start < items.length) break
    start--
  }
  return items.slice(start)
}

/** 模型按要求输出 JSON 时偶尔会包一层代码块，或在前后加一句话。解析不了就返回 undefined，由调用方当作不合格处理。 */
export function parseJson(text: string): unknown {
  // 前后可能带着说明，只取最外层的对象。
  const body = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)
  try {
    return JSON.parse(body)
  } catch {
    return undefined
  }
}
