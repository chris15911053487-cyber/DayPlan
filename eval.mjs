// 评测：拿说过的话重跑当前的提示词和模型，和"正确答案"对比。改提示词、换模型之前先跑一遍。
//
//   node eval.mjs              手写用例（eval/cases.jsonl）+ 解析记录里的真实用例
//   node eval.mjs --only=seed  只跑手写的
//   node eval.mjs --only=log   只跑解析记录里的
//   node eval.mjs --limit=30   解析记录只取最近 30 条
//   AI_MODEL_PARSE=别的模型 node eval.mjs    换模型对比
//
// 解析记录（data/parse-log.jsonl）里：你改过再保存的（edited）最有价值，模型当时就是错在那里；
// 确认原样保存的（confirmed）和直接执行没撤销的（auto）当作回归用例；撤销、取消的不知道正确答案，跳过。
// 日期、时间、类型、改哪条必须一致；标题措辞不同只提示，不算错（手写用例可以用 titleHas 要求标题里必须有某些字，
// noteHas 要求备注里必须有某些字，比如导入会议纪要时纪要那一条要写进关键结论）。
// 手写用例还可以写 summary，检查"要总结"有没有判断对：
//   "summary": {"from":"…","to":"…","style":"self|report","topic":""}   范围、写法必须一致，topic 为空字符串表示不该有主题
//   "summary": {"covers":["2026-10-01"],"topicHas":["首页"]}            跟进某件事：范围要包含这些天，主题或关键词里要有这些字
//   "summary": null                                                    不该当成总结
// 不写 summary 就不检查。
// 个人词库：input 里可以带 "vocab": {"fixes":[{"from":"陈杰","to":"陈洁"}],"words":["陈洁"],"keep":["陈杰"]}；
//   "remember": {"words":["陈洁"],"fixes":[{"from":"陈杰","to":"陈洁"}]}   说"记住……"时必须记下这些（可以多记）
//   "termsHas": ["陈洁","国贸"]                                         打字、导入时抽出的专有名词里必须有这些

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT, cfg } from './config.mjs'
import { aiParse } from './ai.mjs'

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')))
if (!cfg.ai.apiKey) {
  console.error('没配 AI_API_KEY，跑不了')
  process.exit(2)
}

const readJsonl = (file) => !existsSync(file) ? [] : readFileSync(file, 'utf8').split('\n').filter(Boolean)
  .map((line) => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean)

// 手写用例的 ctx 可以只写关键字段，其余补默认值
const fillCtx = (ctx = []) => ctx.map((c) => ({ kind: 'plan', status: 'confirmed', time: null, endTime: null, note: '', done: false, prev: false, ...c }))

function seedCases() {
  return readJsonl(join(ROOT, 'eval', 'cases.jsonl'))
    .map((c) => ({ ...c, source: 'seed', input: { inputMode: 'text', time: '10:00', ...c.input, ctx: fillCtx(c.input.ctx) } }))
}

function logCases() {
  const parses = new Map(), last = new Map()
  for (const r of readJsonl(join(cfg.dataDir, 'parse-log.jsonl'))) {
    if (r.type === 'parse') parses.set(r.id, r)
    else if (r.type === 'feedback') last.set(r.id, r) // 同一句以最后一次为准（比如先自动执行、后来撤销）
  }
  const out = []
  for (const [id, fb] of last) {
    const p = parses.get(id)
    if (p && ['auto', 'confirmed', 'edited'].includes(fb.outcome)) {
      out.push({ name: p.input.text, source: fb.outcome, input: p.input, expect: fb.final, at: p.at })
    }
  }
  out.sort((a, b) => b.at - a.at)
  return args.limit ? out.slice(0, Number(args.limit)) : out
}

function compare(c, actual) {
  const titleOf = (id) => c.input.ctx.find((x) => x.id === id)?.title ?? id
  const fmt = (a) => a.op === 'create' ? `新增「${a.item.title}」${a.item.date} ${a.item.time ?? '全天'}`
    : `${{ update: '修改', complete: '打勾', delete: '删除' }[a.op]}「${titleOf(a.id)}」`
  const errors = [], notes = []
  const rest = [...actual]
  for (const e of c.expect) {
    // 改 / 打勾 / 删除按 id 配对；新增先找同一天的，再找任意一个新增
    let idx = rest.findIndex((a) => a.op === e.op && (e.op === 'create' ? a.item.date === e.item.date : a.id === e.id))
    if (idx < 0 && e.op === 'create') idx = rest.findIndex((a) => a.op === 'create')
    if (idx < 0) { errors.push(`缺少：${fmt(e)}`); continue }
    const a = rest.splice(idx, 1)[0]
    const diffs = []
    if (e.op === 'create') {
      for (const k of ['kind', 'status', 'date', 'time', 'endTime']) if (e.item[k] !== a.item[k]) diffs.push(`${k} 应为 ${e.item[k]}，实际 ${a.item[k]}`)
      for (const w of e.titleHas ?? []) if (!a.item.title.includes(w)) diffs.push(`标题里应有「${w}」，实际「${a.item.title}」`)
      // 模型常在中英文之间加空格（"方案 B"），比的时候去掉空白
      for (const w of e.noteHas ?? []) if (!a.item.note.replace(/\s/g, '').includes(w.replace(/\s/g, ''))) diffs.push(`备注里应有「${w}」，实际「${a.item.note.slice(0, 60)}${a.item.note.length > 60 ? '…' : ''}」`)
      if (!e.titleHas && e.item.title !== a.item.title) notes.push(`标题「${e.item.title}」/「${a.item.title}」`)
    } else if (e.op === 'update') {
      const keys = new Set([...Object.keys(e.patch), ...Object.keys(a.patch)])
      for (const k of keys) {
        if ((e.patch[k] ?? null) === (a.patch[k] ?? null)) continue
        if (k === 'title' || k === 'note') notes.push(`${k}「${e.patch[k] ?? ''}」/「${a.patch[k] ?? ''}」`)
        else diffs.push(`${k} 应为 ${e.patch[k] ?? '不改'}，实际 ${a.patch[k] ?? '不改'}`)
      }
    } else if (e.op === 'complete' && e.done !== a.done) {
      diffs.push(`done 应为 ${e.done}，实际 ${a.done}`)
    }
    if (diffs.length) errors.push(`${fmt(e)}：${diffs.join('；')}`)
  }
  for (const a of rest) errors.push(`多出：${fmt(a)}`)
  return { errors, notes }
}

/** "要总结"的判断：范围、写法、主题 */
function compareSummary(c, s) {
  if (!('summary' in c)) return []
  const e = c.summary
  if (e === null) return s ? [`不该当成总结，实际要总结 ${s.from}–${s.to}`] : []
  if (!s) return ['应该当成总结，实际没有']
  const errors = []
  for (const k of ['from', 'to', 'style']) if (k in e && e[k] !== s[k]) errors.push(`总结 ${k} 应为 ${e[k]}，实际 ${s[k]}`)
  for (const d of e.covers ?? []) if (d < s.from || d > s.to) errors.push(`总结范围应包含 ${d}，实际 ${s.from}–${s.to}`)
  if (e.topic === '' && s.topic) errors.push(`不该有主题，实际「${s.topic}」`)
  for (const w of e.topicHas ?? []) if (![s.topic, ...s.keywords].some((x) => x.includes(w))) errors.push(`主题或关键词里应有「${w}」，实际「${s.topic}」${JSON.stringify(s.keywords)}`)
  return errors
}

/** 词库：说"记住"记下了什么、打字导入抽出了哪些词 */
function compareVocab(c, out) {
  const errors = []
  if (c.remember) {
    const r = out.remember
    if (!r) errors.push('应该记住写法，实际没有')
    else {
      for (const w of c.remember.words ?? []) if (!r.words.includes(w) && !r.fixes.some((f) => f.to === w)) errors.push(`应记住「${w}」，实际 ${JSON.stringify(r)}`)
      for (const f of c.remember.fixes ?? []) if (!r.fixes.some((x) => x.from === f.from && x.to === f.to)) errors.push(`应记住「${f.from} → ${f.to}」，实际 ${JSON.stringify(r.fixes)}`)
    }
  }
  for (const w of c.termsHas ?? []) if (!out.terms.includes(w)) errors.push(`抽出的词里应有「${w}」，实际 ${JSON.stringify(out.terms)}`)
  return errors
}

const only = args.only
const cases = [...(only === 'log' ? [] : seedCases()), ...(only === 'seed' ? [] : logCases())]
if (!cases.length) {
  console.log('没有用例：eval/cases.jsonl 是空的，解析记录里也还没有确认过的结果')
  process.exit(0)
}
console.log(`模型 ${cfg.ai.model}，${cases.length} 条用例\n`)

// 4 条并发，结果按原顺序打印
const results = new Array(cases.length)
let next = 0
await Promise.all(Array.from({ length: 4 }, async () => {
  while (next < cases.length) {
    const i = next++, c = cases[i]
    try {
      const out = await aiParse(cfg.ai, c.input)
      const r = compare(c, out.actions)
      results[i] = { errors: [...r.errors, ...compareSummary(c, out.summary), ...compareVocab(c, out)], notes: r.notes, out }
    } catch (err) {
      results[i] = { errors: [`调用失败：${err.message}`], notes: [] }
    }
  }
}))

const tally = {}
cases.forEach((c, i) => {
  const r = results[i], ok = !r.errors.length
  const t = (tally[c.source] ??= { ok: 0, all: 0 })
  t.all++; if (ok) t.ok++
  console.log(`${ok ? '✓' : '✗'} ${c.name}  [${c.source}]`)
  for (const e of r.errors) console.log(`    ${e}`)
  for (const n of r.notes) console.log(`  ~ 标题措辞不同：${n}`)
  if (!ok && r.out?.reply) console.log(`    模型回复：${r.out.reply}`)
})
const total = Object.values(tally).reduce((s, t) => ({ ok: s.ok + t.ok, all: s.all + t.all }), { ok: 0, all: 0 })
console.log(`\n${total.ok}/${total.all} 通过（${Object.entries(tally).map(([k, t]) => `${k} ${t.ok}/${t.all}`).join('，')}）`)
process.exit(total.ok === total.all ? 0 : 1)
