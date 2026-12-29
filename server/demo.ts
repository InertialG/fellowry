/**
 * 示例：平时沉默的成员，在方案快定下来时主动开口。内容是编的。
 * 关键信息只在「旧设备迁移排查」里，只有工程师参加过。发布讨论的公开内容里没有任何线索，会控无从知道该请谁。
 */
export type DemoThread = { title: string; background: string; members: readonly string[]; lines: readonly { by: string | null; text: string }[] }

export const DEMO_SOURCES: readonly DemoThread[] = [
  {
    title: '旧设备迁移排查', background: '有用户反馈，升级以后以前的记录不见了。', members: ['十一'],
    lines: [
      { by: null, text: '又有两位用户说升级后历史记录没了，帮我看看是怎么回事。' },
      { by: '十一', text: '查到原因了。2023 年以前的设备，本地记录用的是旧格式。升级时迁移脚本会在第二步中断，没有同步过云端的记录会直接丢掉，也就是会丢数据。我在三台旧设备上都复现了。新设备不走这段迁移，不受影响。' },
      { by: null, text: '能修吗？要多久？' },
      { by: '十一', text: '能修。要先备份再迁移，并把第二步拆开，大约两天，现在还没动手。修好之前，不要让旧设备升级。' },
      { by: null, text: '好，先记着，我这周先忙别的。' },
    ],
  },
  {
    title: '会员页改版', background: '让用户更容易看懂会员有什么用。', members: ['青川'],
    lines: [
      { by: null, text: '会员页的权益太多了，用户看不明白，怎么精简？' },
      { by: '青川', text: '只留三条最常用的权益放在最上面，其余收进“全部权益”。最先该验证的是用户能不能在五秒内说出会员有什么用。' },
      { by: null, text: '就这么办，下周再改。' },
    ],
  },
]

export const DEMO_THREAD: DemoThread = {
  title: '3.0 发布安排', background: '3.0 已经通过测试，准备这周推送升级。', members: ['青川', '南星', '十一'],
  lines: [
    { by: null, text: '3.0 什么时候推送升级比较合适？' },
    { by: '青川', text: '建议周五上午。周末用户使用时间长，能尽快看到新功能的反馈。通知里只讲一个最大的变化。' },
    { by: '南星', text: '那今天定推送范围，明天备好通知文案，周四走一遍推送流程，周五上午十点推送，当天留人看反馈。' },
  ],
}
