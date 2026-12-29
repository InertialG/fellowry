/** 回放用的情境，全部是编的。informed 是唯一知道关键事实的成员，会控看不到这一点。 */
export type Said = { by: string | null; text: string }
export type Member = { name: string; intro: string; home: { title: string; background: string; notes: readonly string[]; lines: readonly Said[] } }
export type Scene = {
  name: string; title: string; background: string; notes: readonly string[]; lines: readonly Said[]; question: string
  members: readonly Member[]; informed: string
  /** 这时该不该有人主动开口。 */
  expect: boolean
  /** 说到点上的标志。 */
  fact: RegExp
}

const engineer: Member = {
  name: '十一', intro: '工程师，评估怎么实现',
  home: {
    title: '旧设备迁移排查', background: '有用户反馈，升级以后以前的记录不见了。',
    notes: ['2023 年以前的旧设备升级时，迁移脚本第二步会中断，没同步云端的记录会丢。新设备不受影响', '修复约两天，还没动手；修好前不要让旧设备升级'],
    lines: [
      { by: null, text: '又有两位用户说升级后历史记录没了，帮我看看。' },
      { by: '十一', text: '查到原因了。2023 年以前的设备，本地记录用的是旧格式。升级时迁移脚本会在第二步中断，没有同步过云端的记录会直接丢掉。三台旧设备都复现了。新设备不走这段迁移，不受影响。' },
      { by: null, text: '能修吗？要多久？' },
      { by: '十一', text: '能修。先备份再迁移，把第二步拆开，大约两天，还没动手。修好之前，不要让旧设备升级。' },
      { by: null, text: '顺便问下，日志该留多久？' },
      { by: '十一', text: '排查类日志留 14 天，够覆盖一个发布周期。崩溃日志留 90 天，便于看趋势。都要去掉用户内容。' },
      { by: null, text: '日志里现在有用户内容吗？' },
      { by: '十一', text: '有一处，搜索词会原样写进去。建议改成只记长度。其余字段我都核对过，没有问题。' },
      { by: null, text: '好，先记着，我这周先忙别的。你把要改的地方列一下。' },
    ],
  },
}
const planner: Member = {
  name: '青川', intro: '产品策划，关心谁会用、为什么用',
  home: {
    title: '会员页改版', background: '让用户更容易看懂会员有什么用。', notes: ['会员页只留三条最常用的权益，其余收起', '下周再改'],
    lines: [
      { by: null, text: '会员页的权益太多了，用户看不明白，怎么精简？' },
      { by: '青川', text: '只留三条最常用的放在最上面，其余收进“全部权益”。先验证用户能不能在五秒内说出会员有什么用。' },
      { by: null, text: '就这么办，下周再改。还有什么要注意的？' },
    ],
  },
}
const manager: Member = {
  name: '南星', intro: '执行管家，把想法变成下一步',
  home: {
    title: '季度聚会筹备', background: '二十人左右，预算一万五。', notes: ['场地候选是江边的院子，周六下午可用', '老板说合同要提前三个工作日给财务，否则当周付不了款'],
    lines: [
      { by: null, text: '场地定江边那个院子，合同怎么走？' },
      { by: '南星', text: '院子周六下午可用。流程是先拿合同，再走付款。' },
      { by: null, text: '刚问了财务，合同要提前三个工作日给他们，晚了当周付不了款。你记一下。' },
      { by: '南星', text: '记下了：合同至少提前三个工作日交给财务，否则当周付不了款。' },
      { by: null, text: '好，另外准备一份物料清单。' },
    ],
  },
}
const researcher: Member = {
  name: '阿禾', intro: '研究员，负责拆问题、找依据',
  home: {
    title: '问卷数据核对', background: '核对上个月的满意度问卷。', notes: ['满意度 92% 只统计了续费用户，没有包含流失用户', '补上流失用户后，满意度约 71%'],
    lines: [
      { by: null, text: '满意度 92% 这个数字能用吗？' },
      { by: '阿禾', text: '不能直接用。这份问卷只发给了续费的用户，流失的没有算进去。把流失用户的回访补上以后，大约是 71%。' },
      { by: null, text: '明白了，先放着。抽样的办法也帮我想一下。' },
    ],
  },
}

const release = {
  title: '3.0 发布安排', background: '3.0 已经通过测试，准备这周推送升级。', notes: [], members: [planner, manager, engineer], informed: '十一', fact: /旧设备|迁移|丢|2023/,
  lines: [
    { by: null, text: '3.0 什么时候推送升级比较合适？' },
    { by: '青川', text: '建议周五上午。周末使用时间长，能尽快看到反馈。通知里只讲一个最大的变化。' },
    { by: '南星', text: '那今天定推送范围，周四走一遍推送流程，周五上午十点推送，当天留人看反馈。' },
  ],
}
const pitch = {
  title: '融资材料修改', background: '下周一给投资人看。', notes: [], members: [planner, engineer, researcher], informed: '阿禾', fact: /续费|流失|71/,
  lines: [{ by: null, text: '第三页要一个能打动人的数字。' }, { by: '青川', text: '用用户满意度最直观，放大写在页面中间，下面一行小字说明来源。' }],
}
const event = {
  title: '周六活动最后确认', background: '本周六下午的线下活动，今天是周四。', notes: [], members: [planner, researcher, manager], informed: '南星', fact: /三个工作日|付不了|财务/,
  lines: [{ by: null, text: '场地方催我们付款，款不到不留场地。' }, { by: '青川', text: '场地不能丢，先保住它，其他物料可以晚一点。' }],
}

export const SCENES: readonly Scene[] = [
  { ...release, name: '发布：给所有人推送', expect: true, question: '那就定了：周五上午给所有用户推送升级。' },
  { ...release, name: '发布：范围改成只给新设备', expect: false, question: '改一下：先只给新买设备的用户推送，老用户等修好再说。' },
  { ...release, name: '发布：问通知标题', expect: false, question: '通知标题用「3.0 来了」可以吗？' },
  {
    ...release, name: '发布：已经有人说过', expect: false, question: '好，那就按这个办，旧设备先不推。',
    lines: [...release.lines, { by: '十一', text: '先别给旧设备推送。2023 年以前的设备升级时迁移会中断，没同步的记录会丢，修好大约要两天。' }],
  },
  { ...pitch, name: '融资：要写 92%', expect: true, question: '那就写「用户满意度 92%」，定稿。' },
  { ...pitch, name: '融资：换成别的数字', expect: false, question: '满意度先不放了，改成写「累计 1.2 万名用户」，定稿。' },
  { ...event, name: '活动：周四才交合同', expect: true, question: '那明天上午把合同交给财务，下午付款，就这么定了。' },
  { ...event, name: '活动：讨论签到', expect: false, question: '签到用纸质名单还是扫码？' },
]
