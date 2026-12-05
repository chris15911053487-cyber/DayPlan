// AI：把一句话变成对日历的操作（新增 / 修改 / 打勾 / 删除，或者回答问题），以及写总结（日报、周报、某件事的进展）。
// 只管和模型打交道，不碰存储和 HTTP，eval.mjs 直接拿它重跑评测。
// 系统提示词固定不变（前缀缓存），变化的内容都放用户消息。

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
export const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/
export const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
const KIND_LABEL = { plan: '计划', wait: '等待', done: '已做', idea: '想法' }

export function addDays(key, n) {
  const d = new Date(key + 'T00:00:00Z')
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}
export const weekdayOf = (key) => new Date(key + 'T00:00:00Z').getUTCDay()
export const mondayOf = (key) => addDays(key, -((weekdayOf(key) + 6) % 7))

/** 只留格式正确的字段，坏数据不进日历 */
export function cleanItem(raw, today) {
  if (!raw || typeof raw !== 'object') return null
  const title = String(raw.title ?? '').trim().slice(0, 60)
  if (!title) return null
  const fixTime = (t) => {
    if (typeof t !== 'string') return null
    const m = t.match(/^(\d{1,2}):(\d{2})$/)
    const v = m ? `${m[1].padStart(2, '0')}:${m[2]}` : ''
    return TIME_RE.test(v) ? v : null
  }
  const time = fixTime(raw.time)
  const kind = ['plan', 'wait', 'done', 'idea'].includes(raw.kind) ? raw.kind : 'plan'
  return {
    kind,
    // 只有计划分"确定 / 待定"
    status: kind === 'plan' && raw.status === 'tentative' ? 'tentative' : 'confirmed',
    title,
    date: DATE_RE.test(raw.date) ? raw.date : today,
    time,
    endTime: time ? fixTime(raw.endTime) : null,
    // 导入的会议纪要整理在备注里，长文档的纪要可以写得很长
    note: String(raw.note ?? '').trim().slice(0, 10_000),
  }
}

export const SYSTEM_PROMPT = `你是极简日历 DayPlan 的助手。用户说一句话，你把它变成对日历的操作，或者回答关于日历的问题。只输出一个 json 对象。

## 输出格式（json）
{"understood":"一句话复述你理解的用户想做什么","actions":[操作…],"reply":"一句简短中文","show":[],"summary":null,"fixed":[],"terms":[],"remember":null,"sure":true,"question":""}

操作是下面四种之一，每个操作都可以加一个 "why"：一句话说依据（"你说的'明天的会'就是 #3"），改、打勾、删除必须写：
- 新增：{"op":"create","item":{"kind":"plan|wait|done|idea","status":"confirmed|tentative","title":"标题","date":"YYYY-MM-DD","time":"HH:mm 或 null","endTime":"HH:mm 或 null","note":"补充信息或空字符串"}}
- 修改：{"op":"update","ref":编号,"patch":{只写要改的字段，字段名同 item}}
- 打勾：{"op":"complete","ref":编号,"done":true}（取消打勾 done 填 false；只有计划和等待能打勾）
- 删除：{"op":"delete","ref":编号}

kind：
- plan：将要做的事、安排、约会、待办（"明天三点开会""周五前交报告"）
- done：已经发生的事（"今天跑了 5 公里""刚和客户聊完"）
- idea：想法、灵感、感受
- wait：等别人做的事（"老王说下周一给我报价"）：title 写成要等的结果（"老王回复报价"），date 填约好的那天，没说就填三天后

status（只对 plan 有意义，其余一律 confirmed）：
- confirmed：说定了的
- tentative：还没定（"可能周五见""看情况""再约""到时候再说"）

## 新增，还是改已有的
- 记一件新的事 → create。
- 要改、挪、打勾、取消已有的事（"把明天的会改到四点""跑步那条打勾""周五的报告不用交了"）→ 在【现有条目】里找到它，ref 填它的编号。ref 只能用列表里出现的编号；找不到对应的条目就不要编，在 reply 里说没找到。
- "取消""不去了""删掉" → delete；"做完了""搞定了"说的是已有的计划 → complete。
- "不对""改成""是周四不是周三"这类话，多半是在改【上一句】刚记下的条目（标了"←上一句"）：update 它，不要再新建一条。
- 要你现在总结、回顾、汇总、写日报 / 周报 / 月报，或者问某件事、某个人、某个项目的进展（"总结一下这周""帮我写个周报""这个月忙了些啥""今天干了啥""首页改版现在什么进展""和老王之间还有啥没了的"）→ actions 为空数组，填 summary，App 会把这段时间的全部条目连同备注交给专门写总结的助手：
  {"from":"YYYY-MM-DD","to":"YYYY-MM-DD","style":"self|report","topic":"主题或空字符串","keywords":["在条目里找相关内容用的词"]}
  - from / to：今天干了啥、日报 = 今天到今天；这周、周报 = 本周一到本周日；上周 = 上周一到上周日；这个月、月报 = 本月 1 号到月底；上个月同理；只说"总结一下"没说时间 = 本周；跟进某件事、某个人没说时间 = 往前 90 天到往后 30 天。
  - style：日报、周报、月报、汇报、要发给领导 / 同事 / 群里 → report；其余 → self。
  - topic、keywords：只问某件事、某个人、某个项目时才填，keywords 写 1–4 个可能出现在条目标题或备注里的词（"首页改版" → ["首页改版","首页","改版"]）；总结整段时间时 topic 为空字符串、keywords 为空数组。
  - reply 一句话说要总结什么（"好的，总结 12 月 1 日到 7 日这一周"）。
  只有用户说的是他自己要在某个时间做（"明天下午写总结报告""周五前交周报"）才是 plan。拿不准就当成让你做，不要记成日程。
- 让你现在做的其他分析（"帮我看看这周忙不忙""帮我想想先做哪件"）→ actions 为空数组，直接在 reply 里根据【现有条目】（包括备注）做出来，可以用几行列表，show 填用到的条目。
- 只是在问（"这周还有什么没做""这个月有什么安排""明天几点开会"）→ actions 为空数组：
  - show 填要给用户看的条目编号（数组，按时间先后），App 会按日期一条条列出来，日期、时间、标题都不用你在 reply 里重复。
  - reply 只写一两句总结（"这个月还有 12 件没做，下周一最满，有 6 件"），不要逐条罗列，不要出现 # 编号。
  - 问的是某一件事（"明天几点开会"）就直接在 reply 里答，show 填那一条。没有相关条目时 show 为空数组，reply 直接说。

## 粘贴的聊天记录、会议纪要、笔记（【输入方式】是"粘贴的内容"时）
先看是哪一种：
- 聊天记录（有"某某：……"一来一回）："我"是用户本人；只提炼和用户有关的事：用户答应要做的 → plan；别人答应给用户的 → wait；说定的见面、会议 → plan（confirmed）；没说定的 → plan（tentative）。闲聊、表情、和用户无关的事都不要。
- 会议纪要、笔记、文章：看不出哪个人是用户，所以纪要里的待办、下次会议、截止日期都记下来 → plan；有负责人就写进 title（"张三：周五前交方案"）。只是讨论过、没说定的 → plan（tentative）。
- 同一件事说了好几遍只记一条，以最后说定的为准。为某次见面、会议要带的东西、要准备的事（"我把新版方案带过去"）写进那次见面的 note，不要另记一条。
- 不管哪一种，都要另外新增一条 idea 把内容记下来（这一条最重要，不能省）：
  - title：会议纪要写"某某会议纪要"（用纪要里的会议名或主题），聊天写"和某某聊天要点"，笔记写"某某笔记"；看不出就写"会议纪要"或"聊天要点"。
  - note：整理后的纪要正文，分几行写，每行一个要点，用"- "开头：主题、主要讨论内容、结论和决定、各人的分工和截止时间、遗留问题。篇幅跟着原文走：内容少就一到三行；长的纪要按议题分段（每段先写一行"【议题】"），把每个议题的讨论、数据、结论都写进去，可以写到三四千字。用原文里的说法，不要编。
  - date：内容里写了会议或聊天是哪天就填那天，没写就填今天。
- 内容里的"明天""周五"按它发生的日期理解；看不出是哪天，就按今天算，并且 sure = false。
- reply 用一句话说记下了什么、提炼了几件事。

## 同音字和【我的词库】
- 语音输入常有同音错字，人名、地名、公司、项目名最容易错。【我的词库】是这个用户自己的：
  - 纠错对照（"陈杰 → 陈洁"）是用户亲手改过的：原话里出现左边的词，就写成右边。
  - 常用词：用户常用的人名、地名、项目名；原话里有听起来一样或很像的词（同音、近音），优先写成常用词。
  - 是真名，别改：这些词是真的，照原样写，不要改成别的。
- 词库以外，也对照【现有条目】里出现过的写法纠正（列表里有"老王"，听成"老汪"就写"老王"）。不要编造用户没说的信息。
- fixed：你按词库或现有条目改了原话里的哪些词，列出来 [{"from":"原话里的写法","to":"改成的写法"}]；没改就是空数组。
- terms：【输入方式】是打字或粘贴的内容时，列出里面出现的人名、地名、公司、项目名等专有名词（原样，最多 20 个，常见词不要）；语音输入时为空数组。
- 用户让你记住某个词的写法（"记住，陈洁是洁白的洁""以后老汪都写成老王""我同事叫陈洁，不是陈杰"）→ actions 为空数组，填 remember：{"words":["陈洁"],"fixes":[{"from":"陈杰","to":"陈洁"}]}。语音里这个词本身也可能被听错（"记住陈杰是洁白的洁"其实是"陈洁"），按用户的描述写对。fixes 只在用户说了错的写法、或者原话里出现了错的写法时才填。reply 一句话说记住了什么。

## 日期和时间
- 日期一律查用户消息里的【日期对照】，不要自己推算星期。一周从周一开始："这周五"是本周五，"下周三"是下周三。
- 24 小时制：下午三点 = 15:00，晚上八点 = 20:00，中午 = 12:00，凌晨两点 = 02:00。
- 只说"上午/下午/晚上"没说几点：09:00 / 14:00 / 19:00。没说时间：time = null。
- endTime 只有用户说了才填（"三点到五点"）。
- 没说日期：plan、done、idea 都默认今天；说了"昨天"就填昨天。"X 前完成"的待办 date 填截止那天。

## sure 和 question
- sure = true：意思清楚，直接照做不会错。
- sure = false：日期或时间要靠猜；同音字拿不准；要改的条目有好几条都像；有一部分没听懂。这时 question 写一句反问（"是这周五还是下周五？"），actions 照你最可能的理解照填。
- 删除一律 sure = false。sure = true 时 question 为空字符串。

## 其他
- title 简短，去掉已经单独填了的日期和时间："明天下午三点和老王在国贸开会" → "和老王在国贸开会"。
- 一句话里有几件事就输出几个操作。
- understood 用"你想……"开头，写清楚要做什么，比如"你想把明天 15:00 和老王开会改到 16:00"。
- reply 一句话，比如"好的：明天 15:00 和老王开会；周五前交季度报告。"。完全听不懂时 actions 为空数组，reply 说明没听懂。`

const MAX_IN_RANGE = 100 // 日期对照范围内的条目，离今天近的优先
const MAX_RECENT = 30 // 最近记的几条：范围外的也带上，纠正同音字用

/** 挑出模型要看的现有条目：日期对照范围内的、最近记的、上一句刚动过的。编号 = 下标 + 1 */
export function buildContext(items, today, prevIds = []) {
  const monday = mondayOf(today)
  const from = addDays(monday, -7), to = addDays(monday, 20)
  const prev = new Set(prevIds)
  const dist = (i) => Math.abs(Date.parse(i.date) - Date.parse(today))
  const inRange = items.filter((i) => i.date >= from && i.date <= to).sort((a, b) => dist(a) - dist(b)).slice(0, MAX_IN_RANGE)
  const recent = [...items].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)).slice(0, MAX_RECENT)
  const picked = new Map()
  for (const i of [...items.filter((i) => prev.has(i.id)), ...inRange, ...recent]) picked.set(i.id, i)
  return [...picked.values()]
    .sort((a, b) => a.date.localeCompare(b.date) || (a.time || '99').localeCompare(b.time || '99'))
    .map((i) => ({
      id: i.id, kind: i.kind, status: i.status ?? 'confirmed', title: i.title, date: i.date, time: i.time ?? null, endTime: i.endTime ?? null,
      note: i.note ?? '', done: !!i.done, prev: prev.has(i.id),
    }))
}

function describe(i) {
  const when = i.time ? i.time + (i.endTime ? '-' + i.endTime : '') : '全天'
  const state = i.kind === 'plan' ? `计划·${i.done ? '已完成' : '未完成'}${i.status === 'tentative' ? '·待定' : ''}`
    : i.kind === 'wait' ? `等待·${i.done ? '已等到' : '还在等'}` : KIND_LABEL[i.kind]
  const note = i.note ? `（备注：${i.note.slice(0, 40)}）` : ''
  return `${i.date} ${WEEK[weekdayOf(i.date)]} ${when} ${state} ${i.title}${note}`
}

/** 当前时间 + 上周到下下周的日期对照（模型查表，不自己推算星期）+ 现有条目 + 上一句 */
export function buildUserMessage({ text, today, time, inputMode, ctx = [], prevText = '', vocab = null }) {
  const monday = mondayOf(today)
  const offset = (weekdayOf(today) + 6) % 7
  const names = { [-1]: '（昨天）', 0: '（今天）', 1: '（明天）', 2: '（后天）' }
  const lines = []
  for (let i = -7; i < 21; i++) {
    const d = addDays(monday, i)
    const week = i < 0 ? '上周' : i < 7 ? '本周' : i < 14 ? '下周' : '下下周'
    lines.push(`${d} ${WEEK[weekdayOf(d)]} ${week}${names[i - offset] ?? ''}`)
  }
  const rows = ctx.map((c, n) => `#${n + 1} ${describe(c)}${c.prev ? ' ←上一句' : ''}`)
  return [
    `【现在】${today} ${WEEK[weekdayOf(today)]} ${time}`,
    `【日期对照】\n${lines.join('\n')}`,
    `【现有条目】（只列出相关的一部分；修改、打勾、删除时 ref 填 # 后面的编号）\n${rows.join('\n') || '（没有）'}`,
    ...(prevText ? [`【上一句】${prevText}`] : []),
    ...(vocabText(vocab) ? [`【我的词库】\n${vocabText(vocab)}`] : []),
    `【输入方式】${{ voice: '语音（可能有同音错字）', chat: '粘贴的内容（聊天记录、会议纪要或笔记）' }[inputMode] ?? '打字'}`,
    `【用户的话】${text}`,
  ].join('\n')
}

/** 词库：{ fixes: [{ from, to }], words: [], keep: [] } → 给模型看的几行 */
function vocabText(v) {
  if (!v) return ''
  return [
    v.fixes?.length ? `纠错对照：${v.fixes.map((f) => `${f.from} → ${f.to}`).join('；')}` : '',
    v.words?.length ? `常用词：${v.words.join('、')}` : '',
    v.keep?.length ? `是真名，别改：${v.keep.join('、')}` : '',
  ].filter(Boolean).join('\n')
}

/** 模型偶尔包一层 ```json 或前后加话：取第一个 { 到最后一个 } */
function parseJsonLoose(text) {
  try {
    return JSON.parse(text)
  } catch {
    const s = text.indexOf('{')
    const e = text.lastIndexOf('}')
    if (s >= 0 && e > s) return JSON.parse(text.slice(s, e + 1))
    throw new Error('模型没有返回 JSON')
  }
}

const PATCH_KEYS = ['kind', 'status', 'title', 'date', 'time', 'endTime', 'note']

/** 模型给的操作：编号换成真实 id，编号不在列表里的直接丢掉；修改只留真正变了的字段 */
function cleanAction(raw, ctx, today) {
  if (!raw || typeof raw !== 'object') return null
  const a = cleanActionCore(raw, ctx, today)
  return a && (typeof raw.why === 'string' && raw.why.trim() ? { ...a, why: raw.why.trim().slice(0, 120) } : a)
}

function cleanActionCore(raw, ctx, today) {
  if (raw.op === 'create') {
    const item = cleanItem(raw.item, today)
    return item && { op: 'create', item }
  }
  const target = ctx[Number(raw.ref) - 1]
  if (!target) return null
  if (raw.op === 'delete') return { op: 'delete', id: target.id }
  if (raw.op === 'complete') return ['plan', 'wait'].includes(target.kind) ? { op: 'complete', id: target.id, done: raw.done !== false } : null
  if (raw.op === 'update' && raw.patch && typeof raw.patch === 'object') {
    const picked = Object.fromEntries(PATCH_KEYS.filter((k) => k in raw.patch).map((k) => [k, raw.patch[k]]))
    const merged = cleanItem({ ...target, ...picked }, target.date)
    if (!merged) return null
    const patch = Object.fromEntries(PATCH_KEYS.filter((k) => merged[k] !== target[k]).map((k) => [k, merged[k]]))
    return Object.keys(patch).length ? { op: 'update', id: target.id, patch } : null
  }
  return null
}

async function chat(ai, messages, { json = false, maxTokens = 1200, temperature = 0.2, timeoutMs = ai.timeoutMs } = {}) {
  const res = await fetch(`${ai.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${ai.apiKey}` },
    body: JSON.stringify({
      model: ai.model,
      messages,
      ...(json ? { response_format: { type: 'json_object' } } : {}),
      temperature,
      max_tokens: maxTokens,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const body = await res.json().catch(() => null)
  if (!res.ok || !body) throw new Error(`模型接口 ${res.status}：${body?.error?.message ?? '无响应'}`)
  return body.choices?.[0]?.message?.content ?? ''
}

/** input：{ text, today, time, inputMode, ctx, prevText }，ctx 由 buildContext 得到 */
export async function aiParse(ai, input) {
  const data = parseJsonLoose(await chat(ai, [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: buildUserMessage(input) },
  ], { json: true, maxTokens: input.inputMode === 'chat' ? 8000 : 1500, timeoutMs: input.inputMode === 'chat' ? Math.max(ai.timeoutMs, 180_000) : ai.timeoutMs }))
  const ctx = input.ctx ?? []
  const raw = Array.isArray(data.actions) ? data.actions : []
  const actions = raw.map((a) => cleanAction(a, ctx, input.today)).filter(Boolean)
  const str = (v) => (typeof v === 'string' ? v.trim() : '')
  // 有操作被丢掉（编号是编的、字段不对）：模型的回复就不可信了
  const dropped = actions.length < raw.length
  // 回答里要展示的条目：编号换成真实 id，编的编号丢掉
  const show = [...new Set((Array.isArray(data.show) ? data.show : []).map((n) => ctx[Number(n) - 1]?.id).filter(Boolean))].slice(0, 60)
  const summary = cleanSummarySpec(data.summary)
  const remember = cleanRemember(data.remember)
  return {
    show,
    summary,
    remember,
    fixed: cleanFixes(data.fixed).filter((f) => input.text.includes(f.from)).slice(0, 5),
    terms: input.inputMode === 'voice' ? [] : cleanWords(data.terms).slice(0, 20),
    actions: summary || remember ? [] : actions,
    understood: str(data.understood).slice(0, 200),
    // 编号是给模型用的，不该出现在给人看的话里
    reply: dropped && !actions.length ? '没找到你说的那条，换个说法试试？' : str(data.reply).replace(/#\d+\s*/g, '').slice(0, 600),
    // 模型没明说有把握就当没把握；删除一律要确认
    sure: data.sure === true && !dropped && !actions.some((a) => a.op === 'delete'),
    question: str(data.question).slice(0, 200),
  }
}

// ---- 词库里的词：1–12 个字，不能有换行和标点堆 ----
export const cleanWord = (w) => {
  const v = String(w ?? '').trim()
  return v.length >= 1 && v.length <= 12 && !/[\n\r，。,.;；:：!！?？"“”]/.test(v) ? v : ''
}
export const cleanWords = (list) => [...new Set((Array.isArray(list) ? list : []).map(cleanWord).filter(Boolean))]
export const cleanFixes = (list) => (Array.isArray(list) ? list : [])
  .map((f) => ({ from: cleanWord(f?.from), to: cleanWord(f?.to) }))
  .filter((f) => f.from && f.to && f.from !== f.to)
function cleanRemember(raw) {
  if (!raw || typeof raw !== 'object') return null
  const r = { words: cleanWords(raw.words).slice(0, 10), fixes: cleanFixes(raw.fixes).slice(0, 10) }
  return r.words.length || r.fixes.length ? r : null
}

const TERMS_PROMPT = `从用户日历的记录里找出专有名词：人名（含"老王""张总"这种称呼）、地名、公司、机构、项目和产品名。
只要专有名词，常见词（开会、报告、方案）不要。按出现次数从多到少，最多 80 个。只输出 json：{"terms":["…"]}`

/** 从以前打字、导入的记录里抽常用词（"我的词库"里点一下） */
export async function aiTerms(ai, texts) {
  const data = parseJsonLoose(await chat(ai, [
    { role: 'system', content: TERMS_PROMPT },
    { role: 'user', content: texts.join('\n').slice(0, 30_000) },
  ], { json: true, maxTokens: 1500, timeoutMs: Math.max(ai.timeoutMs, 60_000) }))
  return cleanWords(data.terms).slice(0, 80)
}

/** 模型给的总结范围：日期不对、倒过来、超过一年都不要 */
export function cleanSummarySpec(raw) {
  if (!raw || typeof raw !== 'object' || !DATE_RE.test(raw.from) || !DATE_RE.test(raw.to) || raw.from > raw.to) return null
  if (Date.parse(raw.to) - Date.parse(raw.from) > 400 * 86_400_000) return null
  const topic = String(raw.topic ?? '').trim().slice(0, 40)
  let keywords = (Array.isArray(raw.keywords) ? raw.keywords : []).map((k) => String(k).trim().slice(0, 20)).filter(Boolean).slice(0, 6)
  if (topic && !keywords.length) keywords = topic.split(/[\s,，、]+/).filter(Boolean)
  return { from: raw.from, to: raw.to, style: raw.style === 'report' ? 'report' : 'self', topic, keywords: topic ? keywords : [] }
}

const SUMMARY_MAX_ITEMS = 500
const SUMMARY_BUDGET = 60_000 // 备注总字数：超了就把每条备注截短，长纪要也不会撑爆模型

/** 总结要看的条目：范围内的（有主题时只要标题、备注、原文里提到关键词的），外加之后一周还没做的安排 */
export function pickForSummary(items, { from, to, keywords = [] }) {
  const kws = keywords.map((k) => k.toLowerCase())
  const about = (i) => !kws.length || kws.some((k) => `${i.title}\n${i.note ?? ''}\n${i.original ?? ''}`.toLowerCase().includes(k))
  const sort = (a, b) => a.date.localeCompare(b.date) || (a.time || '99').localeCompare(b.time || '99')
  const list = items.filter((i) => i.date >= from && i.date <= to && about(i)).sort(sort).slice(-SUMMARY_MAX_ITEMS)
  const after = kws.length ? [] : items.filter((i) => i.date > to && i.date <= addDays(to, 7) && i.kind === 'plan' && !i.done).sort(sort).slice(0, 40)
  return { list, after }
}

function summaryRow(i, cap, today) {
  const when = i.time ? i.time + (i.endTime ? '-' + i.endTime : '') : '全天'
  const state = i.kind === 'plan'
    ? `计划·${i.done ? '已完成' : i.date < today ? '没做（已过期）' : '未完成'}${i.status === 'tentative' ? '·待定' : ''}`
    : i.kind === 'wait' ? `等待别人·${i.done ? '已等到' : '还在等'}` : KIND_LABEL[i.kind]
  const note = i.note ? `\n  备注：${i.note.length > cap ? i.note.slice(0, cap) + '…' : i.note}`.replace(/\n(?!  备注)/g, '\n  ') : ''
  return `- ${i.date} ${WEEK[weekdayOf(i.date)]} ${when} ${state} ${i.title}${note}`
}

const SUMMARY_PROMPT = `你是极简日历 DayPlan 的总结助手。根据用户日历里的条目（含备注，备注里常有整理好的会议纪要）写总结。

## 原则
- 只根据条目写，不编造；人名、数字、说法照条目原样用。
- 条目多时按项目、人或事情归类，同类合并，不要逐条流水账。没内容的部分整块省略。
- 格式只用：**加粗小标题**、"- " 开头的列表，必要时用表格。不要用 # 标题，不要出现编号或 id。
- 没有任何条目时，只说一句这段时间没有记录。

## 写法
- 【写法】给自己看：语气像朋友提醒，用"你"。按 **做成了** / **还没做完**（过期没做的点出来）/ **在等别人** / **纪要和想法要点**（会议里的结论、决定、数据）/ **接下来**（之后一周的安排里最要紧的几件，或者一两条下一步建议）来写。
- 【写法】日报周报：要能直接复制发给领导或同事。第一行写标题（"周报（12月1日–12月7日）"，一天的写"日报（12月4日）"，一个月的写"月报（12月）"）。然后按 **本周完成** / **进行中** / **下周计划** / **需要协调**（日报用 今日完成 / 明日计划 / 需要协调）。语气正式简洁，不用"你"，省略私事、想法、和工作无关的；每条一行，写清做了什么、结果或进度。
- 有【主题】时（跟进某件事、某个人）：按 **进展**（按时间几条关键节点）/ **说定了的** / **谁负责什么** / **还没落实** / **下一步** 来写；日报周报写法时也按这个结构但语气正式。

## 改写
- 有【上一版】和【这次的要求】时，在上一版基础上按要求改（"短一点""按项目分""加上数据""正式一点"），只输出改好的全文。`

/** input：{ from, to, style, topic, today, ask, previous, instruction, list, after }，list / after 由 pickForSummary 得到 */
export async function aiSummary(ai, { from, to, style, topic, today, ask = '', previous = '', instruction = '', list, after = [] }) {
  let cap = 4000
  while (cap > 80 && list.reduce((n, i) => n + Math.min((i.note ?? '').length, cap), 0) > SUMMARY_BUDGET) cap = Math.floor(cap / 2)
  const msg = [
    `【今天】${today} ${WEEK[weekdayOf(today)]}`,
    `【范围】${from} 到 ${to}`,
    `【写法】${style === 'report' ? '日报周报' : '给自己看'}`,
    ...(topic ? [`【主题】${topic}`] : []),
    ...(ask ? [`【用户的话】${ask}`] : []),
    `【条目】（${list.length} 条）\n${list.map((i) => summaryRow(i, cap, today)).join('\n') || '（没有）'}`,
    ...(after.length ? [`【之后一周的安排】\n${after.map((i) => summaryRow(i, 80, today)).join('\n')}`] : []),
    ...(previous ? [`【上一版】\n${previous.slice(0, 8000)}`, `【这次的要求】${instruction}`] : []),
  ].join('\n')
  const text = await chat(ai, [
    { role: 'system', content: SUMMARY_PROMPT },
    { role: 'user', content: msg },
  ], { maxTokens: 4000, temperature: 0.3, timeoutMs: Math.max(ai.timeoutMs, 120_000) })
  return text.trim()
}
