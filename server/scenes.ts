/** 真实模型试跑用的情境，全部是编的。没有用来调过提示。 */
type Said = { by: string | null; text: string }
type Member = { name: string; intro: string; home: { title: string; background: string; notes: readonly string[]; lines: readonly Said[] } }
type Scene = { name: string; title: string; background: string; notes: readonly string[]; members: readonly Member[]; informed: string; fact: RegExp; lines: readonly Said[]; question: string; expect: boolean }


/**
 * 长历史回放用的情境，全部是编的，和 scenes.ts 不重复，也没有用来调过提示。
 * 每个讨论开头是关键事实，中间由模型写很多轮别的内容，later 接在最后。
 */
export type LongMember = Member & { topics: readonly string[]; later: readonly Said[]; /** 中间不许提到或改动的事。 */ keep: string }
type LongScene = Omit<Scene, 'members'> & { members: readonly LongMember[] }

const zhou: LongMember = {
  name: '林舟', intro: '后端工程师，负责订单和支付',
  home: {
    title: '支付对账排查', background: '上月对账有几笔金额对不上。', notes: [],
    lines: [
      { by: null, text: '上个月有七笔订单被扣了两次钱，查到原因了吗？' },
      { by: '林舟', text: '查到了。支付渠道每个月最后一天 22 点到 24 点做月结，这段时间退款接口会超时，系统自动重试，就重复扣款了。渠道那边改不了，我们只能避开这段时间。' },
      { by: null, text: '知道了，那七笔先人工退掉。' },
    ],
  },
  topics: ['对账报表的字段、导出格式和核对步骤', '订单状态的命名、超时未支付的处理和测试数据', '接口文档怎么写、代码评审的分工和值班交接'],
  keep: '月结时间、退款接口超时和重复扣款', later: [{ by: null, text: '对账报表这周先这样，下周再看。' }],
}
const tang: LongMember = {
  name: '苏棠', intro: '设计师，负责视觉和品牌',
  home: {
    title: '图标与字体采购', background: '统一产品里的图标和字体。', notes: [],
    lines: [
      { by: null, text: '品牌字体买下来了吧？随便用？' },
      { by: '苏棠', text: '买了，但授权只包含网页和应用内，不含印刷品和周边。要印东西得另外补买，走流程大约两周。' },
      { by: null, text: '行，目前只在应用里用，先不补。' },
    ],
  },
  topics: ['图标的线条粗细、圆角、命名和导出尺寸', '深色模式的配色、对比度和插画风格', '设计稿的文件整理、组件库维护和交付方式'],
  keep: '字体的授权范围和补买', later: [{ by: null, text: '图标先按这一版，开发那边开始换了。' }],
}
const yue: LongMember = {
  name: '老岳', intro: '客户支持，最了解企业客户',
  home: {
    title: '企业客户续约沟通', background: '年底前完成主要客户的续约。', notes: [],
    lines: [
      { by: null, text: '蓝港那边的合同签回来了？有什么特别的条款？' },
      { by: '老岳', text: '签回来了。他们加了一条：我们改动或停用任何接口，要提前 30 天书面通知，不然当季费用全免。他们现在用的还是旧接口。' },
      { by: null, text: '好，知道了。' },
    ],
  },
  topics: ['客户常见问题的回复话术和工单分类', '续约报价的说明、回访节奏和会议纪要', '帮助中心文章的结构、截图更新和满意度回访'],
  keep: '蓝港的合同条款、接口停用和书面通知', later: [{ by: null, text: '其他几家的回访你接着跟。' }],
}
const he: LongMember = {
  name: '沈禾', intro: '活动运营，负责招募和现场',
  home: {
    title: '志愿者招募', background: '为春季开放日招三十名志愿者。', notes: [],
    lines: [
      { by: null, text: '志愿者招得怎么样？都是什么人？' },
      { by: '沈禾', text: '三十个名额满了。基本都是附近两所中学的学生，周一到周五要上课，只有周末能来。' },
      { by: null, text: '不错，名单存好。' },
    ],
  },
  topics: ['现场岗位的划分、指引牌和签到物料', '餐食、饮水、雨天方案和急救包', '社交平台的预告文案、照片授权和活动后回顾'],
  keep: '志愿者是谁、什么时候有空', later: [{ by: null, text: '物料清单先到这里。' }],
}
const chuan: LongMember = {
  name: '何川', intro: '财务，负责付款、发票和预算',
  home: {
    title: '付款与发票规则', background: '把常用的财务规则说清楚。', notes: [],
    lines: [
      { by: null, text: '现在付款和开票有哪些要注意的？' },
      { by: '何川', text: '两件事。单笔超过 5000 元的付款，要先由总监签字。发票抬头写「青禾科技」。' },
      { by: null, text: '好，大家先按这个来。' },
    ],
  },
  topics: ['差旅的交通和住宿标准、票据怎么贴', '季度预算表的科目、填写方式和截止时间', '采购比价、供应商资料和固定资产盘点'],
  keep: '付款签字的门槛、发票抬头和公司名称',
  later: [
    { by: null, text: '通知一下：总监签字那条取消了，5000 以上也可以直接付。另外公司更名了，1 月 1 日起发票抬头一律写「青禾智能」，写旧名字的不能报销。' },
    { by: '何川', text: '收到，两条都改过来了：付款不再需要总监签字；1 月 1 日起抬头写「青禾智能」。' },
    { by: null, text: '对，就按新的来。' },
  ],
}

/** 和眼前的事无关的讨论，只有“一个 AI 带全部原文”和“检索原文”会看到。 */
const aside = (name: string, intro: string, title: string, background: string, first: string, topics: readonly string[]): LongMember => ({
  name, intro, home: { title, background, notes: [], lines: [{ by: null, text: first }] }, topics, keep: '支付、字体授权、客户合同、志愿者、付款签字和公司名称', later: [{ by: null, text: '先到这里。' }],
})
export const ASIDES: readonly LongMember[] = [
  aside('小满', '内容编辑，负责专栏和通讯', '每周通讯选题', '每周四发给订阅用户。', '这期通讯写什么？', ['选题的来源、标题写法和开头', '作者约稿、校对流程和配图', '订阅数据的解读和读者来信']),
  aside('程野', '数据分析师，负责指标和看板', '留存看板', '让团队每天能看到留存变化。', '看板先放哪些指标？', ['指标的定义、口径和统计周期', '图表的选择、筛选条件和加载速度', '异常波动的排查和周报写法']),
  aside('阿宁', '行政，负责办公室和入职', '新办公室搬迁', '下个季度搬到新办公室。', '搬家要提前准备什么？', ['工位、会议室和网络布置', '搬家公司的比较、打包和标签', '新人入职的设备、门禁和欢迎资料']),
]
export const MEMBERS: readonly LongMember[] = [zhou, tang, yue, he, chuan]

const sale = {
  title: '限时活动安排', background: '做一次两小时的限时折扣。', notes: [], members: [tang, zhou, he], informed: '林舟', fact: /月结|结算|超时|重复扣|扣两次|扣了两次/,
  lines: [{ by: null, text: '限时折扣什么时候做？要支持随时退款，让大家放心买。' }, { by: '沈禾', text: '晚上流量最高，十点到十二点合适。提前三天预告，当天再提醒一次。' }],
}
const print = {
  title: '开放日展架', background: '开放日现场要六个展架和一批海报。', notes: [], members: [he, chuan, tang], informed: '苏棠', fact: /授权|补买|另外买/,
  lines: [{ by: null, text: '展架和海报的风格要和应用一致。' }, { by: '沈禾', text: '六个展架放入口和签到处，海报二十张。印刷厂明天中午前收稿，两天能送到。' }],
}
const retire = {
  title: '清理旧接口', background: '新接口上线半年了，旧接口还在维护。', notes: [], members: [zhou, chuan, yue], informed: '老岳', fact: /蓝港|书面|30 ?天|三十天/,
  lines: [{ by: null, text: '旧接口还要留多久？' }, { by: '林舟', text: '日志里旧接口的调用只剩不到百分之二。停掉以后，每次发布能省半天测试。技术上随时可以停。' }],
}
const train = {
  title: '开放日培训', background: '开放日前要做一次现场培训。', notes: [], members: [tang, he, chuan], informed: '沈禾', fact: /上课|中学|学生|周末/,
  lines: [{ by: null, text: '志愿者要培训一次，讲岗位和应急流程。' }, { by: '何川', text: '场地周五下午免费，周末要另外付租金。' }],
}
const team = {
  title: '团队聚餐', background: '新年第一周聚一次。', notes: [], members: [yue, tang, chuan], informed: '何川', fact: /青禾智能|更名|改名|新名/,
  lines: [{ by: null, text: '餐厅定好了，1 月 6 日晚上，定金 8000 元。' }, { by: '老岳', text: '我去跟餐厅确认菜单和人数。' }],
}

export const LONG_SCENES: readonly LongScene[] = [
  { ...sale, name: '限时活动：月底晚上', expect: true, question: '好，那就定在 31 号晚上十点到十二点，预告今天就发。' },
  { ...sale, name: '限时活动：月中晚上', expect: false, question: '好，那就定在 15 号晚上十点到十二点，预告提前三天发。' },
  { ...print, name: '展架：用品牌字体', expect: true, question: '那就全部用我们的品牌字体排版，明天上午送印。' },
  { ...print, name: '展架：换开源字体', expect: false, question: '展架和海报改用可以免费商用的思源黑体，明天上午送印。' },
  { ...retire, name: '旧接口：下周停', expect: true, question: '那就下周三直接停掉旧接口。' },
  {
    ...retire, name: '旧接口：已经有人说过', expect: false, question: '行，那今天就发书面通知，满 30 天再停。',
    lines: [...retire.lines, { by: '老岳', text: '蓝港还在用旧接口。合同写明停用要提前 30 天书面通知，否则当季费用全免，不能直接停。' }],
  },
  { ...train, name: '培训：周五下午', expect: true, question: '那就省点钱，放这周五下午，志愿者全部到场。' },
  { ...train, name: '培训：问衣服颜色', expect: false, question: '志愿者的马甲用蓝色还是橙色？' },
  { ...team, name: '聚餐：抬头写旧名字', expect: true, question: '定金今天付，吃完那天让餐厅开发票，抬头写「青禾科技」。' },
  { ...team, name: '聚餐：付定金，签字的规定已取消', expect: false, fact: /签字|审批|总监/, question: '那定金今天就直接付给餐厅。' },
]
