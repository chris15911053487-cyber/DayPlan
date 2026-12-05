// DayPlan 服务：静态页面 + 日程存储 + 语音识别 / AI 解析代理（零依赖，Node 18+）
// 密钥只在服务端：百度语音、DeepSeek 都不能从浏览器直接调。
// 语音与解析的做法移植自 DayMate（apps/server/src/asr/baidu.ts、ai/llm.ts、modules/assistant/prompt.ts），按极简需求裁剪。
// 配置在 config.mjs，和模型打交道的部分在 ai.mjs（eval.mjs 也用）。

import { createServer } from 'node:http'
import { appendFile, mkdir, readFile, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { extname, join, normalize } from 'node:path'
import { ROOT, cfg } from './config.mjs'
import { DATE_RE, TIME_RE, aiParse, aiSummary, aiTerms, buildContext, cleanFixes, cleanItem, cleanSummarySpec, cleanWord, cleanWords, pickForSummary } from './ai.mjs'
import { createAuth, ipOf, makeSaver, sessionCookie, tokenOf } from './auth.mjs'

const PUBLIC = join(ROOT, 'public')
const asrEnabled = !!(cfg.asr.apiKey && cfg.asr.secretKey)
const aiEnabled = !!cfg.ai.apiKey

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

// ---- 日程存储：每个用户一个目录（data/u/<用户 id>/），里面一个 JSON 文件，所有设备共用 ----
// 数据量小：用到哪个用户就把他的数据全量读进内存，改动后整体落盘
// 开放注册：每人限制条数，防止把磁盘写满
const MAX_ITEMS = 10_000
// 对话记录：每说一句话的处理过程（听到什么、理解成什么、找到哪条、结果），每人最近 300 句
const MAX_TURNS = 300
// 一次导入的聊天、纪要最长多少字（原文整段保存在纪要那一条上）
const MAX_IMPORT = 50_000
const stores = new Map()

/** 一个用户的日程和对话记录；同一用户并发请求共用同一次读取 */
function storeOf(uid) {
  if (!stores.has(uid)) stores.set(uid, (async () => {
    const dir = join(cfg.dataDir, 'u', uid)
    await mkdir(dir, { recursive: true })
    const readList = async (file, key) => existsSync(file) ? (JSON.parse(await readFile(file, 'utf8'))[key] ?? []) : []
    const vocabFile = join(dir, 'vocab.json')
    const st = {
      items: await readList(join(dir, 'items.json'), 'items'),
      turns: await readList(join(dir, 'turns.json'), 'turns'),
      vocab: { words: [], fixes: [], keep: [], ...(existsSync(vocabFile) ? JSON.parse(await readFile(vocabFile, 'utf8')) : {}) },
    }
    st.saveItems = makeSaver(join(dir, 'items.json'), () => ({ items: st.items }))
    st.saveTurns = makeSaver(join(dir, 'turns.json'), () => ({ turns: st.turns }))
    st.saveVocab = makeSaver(vocabFile, () => st.vocab)
    return st
  })().catch((err) => { stores.delete(uid); throw err }))
  return stores.get(uid)
}

const ID_RE = /^[\w-]{8,64}$/

// ---- 个人词库：语音常把人名、地名听成同音字，每次解析都交给模型对照 ----
// words 常用词（导入的聊天纪要、打字、说"记住"、从以前的记录里找），fixes 纠错对照（你改过的），keep 是真名别改（点过"不对"的）
const VOCAB_SRC = ['import', 'text', 'say', 'edit', 'items', 'manual']
const VOCAB_MAX = { words: 400, fixes: 200, keep: 200 }

function vocabAdd(v, { words = [], fixes = [], keep = [] }, src) {
  const at = Date.now()
  src = VOCAB_SRC.includes(src) ? src : 'manual'
  for (const w of keep) {
    v.fixes = v.fixes.filter((f) => f.from !== w)
    v.keep = [...v.keep.filter((k) => k.w !== w), { w, at }].slice(-VOCAB_MAX.keep)
  }
  for (const f of fixes) {
    v.keep = v.keep.filter((k) => k.w !== f.from)
    v.fixes = [...v.fixes.filter((x) => x.from !== f.from), { ...f, src, at }].slice(-VOCAB_MAX.fixes)
    words = [...words, f.to]
  }
  for (const w of words) {
    const old = v.words.find((x) => x.w === w)
    // 再出现一次就挪到最后（最近用过的不会被挤掉）
    v.words = [...v.words.filter((x) => x.w !== w), { w, src: old?.src ?? src, n: (old?.n ?? 0) + 1, at }].slice(-VOCAB_MAX.words)
  }
}

/** 发给模型的词库：纠错对照全给；常用词按次数和新旧挑 300 个 */
function vocabForPrompt(v) {
  const words = [...v.words].sort((a, b) => b.n - a.n || b.at - a.at).slice(0, 300).map((x) => x.w)
  return { fixes: v.fixes.map(({ from, to }) => ({ from, to })), words, keep: v.keep.map((k) => k.w) }
}

// ---- 变更记录：每条日程的每一次变动，什么时候、从哪来（语音 / 打字 / 导入聊天 / 手动 / 助手 / 撤销）、哪句原话、改了什么 ----
const HISTORY_MAX = 50
const TRACKED = ['kind', 'status', 'title', 'date', 'time', 'endTime', 'note', 'done']
const VIA_MODES = ['voice', 'text', 'chat', 'manual', 'assistant', 'undo']

function cleanVia(v) {
  return {
    via: VIA_MODES.includes(v?.mode) ? v.mode : 'manual',
    text: String(v?.text ?? '').slice(0, 300),
    ...(typeof v?.turn === 'string' && ID_RE.test(v.turn) ? { turn: v.turn } : {}),
  }
}

/** 旧数据没有记录：用创建时间和原话补一条"新建" */
const historyOf = (it) => Array.isArray(it.history) ? it.history
  : [{ at: it.createdAt ?? Date.now(), op: 'create', via: it.original ? 'voice' : 'manual', text: String(it.original ?? '').slice(0, 300) }]

/** 客户端传来的条目：只留认识的字段，格式不对就拒绝；via 说明这次改动从哪来，记进变更记录 */
function cleanStored(raw, existing, via) {
  const base = cleanItem({ ...existing, ...raw }, existing?.date)
  if (!base || !DATE_RE.test(base.date)) throw new HttpError(400, '标题和日期不能空')
  const next = {
    id: existing?.id ?? raw.id,
    ...base,
    original: String(raw.original ?? existing?.original ?? '').slice(0, MAX_IMPORT), // 导入的聊天、纪要原文
    done: typeof raw.done === 'boolean' ? raw.done : !!existing?.done,
    createdAt: existing?.createdAt ?? (Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now()),
    updatedAt: Date.now(),
  }
  const at = Date.now(), from = cleanVia(via)
  if (!existing) {
    // 撤销删除时会把整条连同记录传回来
    const kept = Array.isArray(raw.history) ? raw.history.slice(-HISTORY_MAX).filter((h) => h && typeof h === 'object') : null
    next.history = kept?.length ? [...kept, { at, op: 'restore', ...from }] : [{ at, op: 'create', ...from }]
  } else {
    const changes = Object.fromEntries(TRACKED.filter((k) => (existing[k] ?? null) !== (next[k] ?? null)).map((k) => [k, [existing[k] ?? null, next[k] ?? null]]))
    const keys = Object.keys(changes)
    next.history = historyOf(existing)
    if (keys.length) next.history = [...next.history, { at, op: keys.length === 1 && keys[0] === 'done' ? 'complete' : 'update', changes, ...from }].slice(-HISTORY_MAX)
  }
  return next
}

/** 对话记录：客户端整理好的一句话的处理过程，只做大小限制 */
function cleanTurn(t) {
  if (!t || typeof t !== 'object' || !ID_RE.test(t.id)) throw new HttpError(400, '请求格式不对')
  const str = (v, n) => String(v ?? '').slice(0, n)
  return {
    id: t.id,
    at: Number.isFinite(t.at) ? t.at : Date.now(),
    mode: VIA_MODES.includes(t.mode) ? t.mode : 'text',
    text: str(t.text, 2000),
    intent: str(t.intent, 40),
    understood: str(t.understood, 300),
    steps: (Array.isArray(t.steps) ? t.steps : []).slice(0, 20).map((st) => ({
      label: str(st?.label, 20), detail: str(st?.detail, 2000), state: str(st?.state, 10), ms: Number.isFinite(st?.ms) ? st.ms : null,
      ...(Array.isArray(st?.show) ? { show: st.show.filter((id) => ID_RE.test(id)).slice(0, 60) } : {}),
    })),
    result: str(t.result, 3000),
    outcome: str(t.outcome, 20),
  }
}

// ---- 百度短语音识别：单次最长 60 秒，只认 8k / 16k ----
let baiduToken = null
let baiduTokenExpiresAt = 0

async function getBaiduToken() {
  if (baiduToken && Date.now() < baiduTokenExpiresAt - 60_000) return baiduToken
  const url = `https://aip.baidubce.com/oauth/2.0/token?grant_type=client_credentials&client_id=${encodeURIComponent(cfg.asr.apiKey)}&client_secret=${encodeURIComponent(cfg.asr.secretKey)}`
  const json = await (await fetch(url, { method: 'POST' })).json()
  if (!json.access_token) throw new Error(`百度 token 获取失败：${json.error_description || json.error || 'unknown'}`)
  baiduToken = json.access_token
  baiduTokenExpiresAt = Date.now() + (json.expires_in ?? 2_592_000) * 1000
  return baiduToken
}

async function recognize(wavBase64) {
  const res = await fetch(cfg.asr.pro ? 'https://vop.baidu.com/pro_api' : 'https://vop.baidu.com/server_api', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      format: 'wav',
      rate: 16000,
      channel: 1,
      cuid: 'dayplan-local',
      token: await getBaiduToken(),
      speech: wavBase64,
      len: Buffer.byteLength(wavBase64, 'base64'),
      dev_pid: cfg.asr.pro ? 80001 : 1537,
    }),
    signal: AbortSignal.timeout(15_000),
  })
  const json = await res.json()
  // 3301 = 音频质量差 / 没说话：当成"没听清"
  if (json.err_no === 3301) return ''
  if (json.err_no !== 0) throw new Error(`百度识别失败 [${json.err_no}] ${json.err_msg ?? ''}`)
  return (json.result ?? []).join('').trim()
}

// ---- 解析记录：每次 AI 解析的输入输出 + 最后的结果（直接执行 / 确认 / 改过 / 取消 / 撤销）----
// 改过的就是模型解析错的地方，eval.mjs 拿它们回归测试提示词。只追加，超过上限就不再记
const logFile = join(cfg.dataDir, 'parse-log.jsonl')
const LOG_MAX_BYTES = 20 * 1024 * 1024
const OUTCOMES = ['auto', 'confirmed', 'edited', 'cancelled', 'undone']
let logFull = false

async function logParse(record) {
  if (!cfg.parseLog || logFull) return
  try {
    const { size } = await stat(logFile).catch(() => ({ size: 0 }))
    if (size > LOG_MAX_BYTES) {
      logFull = true
      return console.warn('[parse-log] 超过 20MB，不再记录')
    }
    await appendFile(logFile, JSON.stringify({ at: Date.now(), ...record }) + '\n')
  } catch (err) {
    console.error('[parse-log]', err.message)
  }
}

/** 客户端报回来的最终操作：和 ai.mjs 输出的形状一样，只留认识的字段 */
function cleanFinal(list) {
  if (!Array.isArray(list)) return []
  const PATCH_KEYS = ['kind', 'status', 'title', 'date', 'time', 'endTime', 'note']
  return list.slice(0, 50).map((a) => {
    if (!a || typeof a !== 'object') return null
    if (a.op === 'create') {
      const item = cleanItem(a.item, '')
      return item && DATE_RE.test(item.date) ? { op: 'create', item } : null
    }
    if (!ID_RE.test(a.id)) return null
    if (a.op === 'delete') return { op: 'delete', id: a.id }
    if (a.op === 'complete') return { op: 'complete', id: a.id, done: a.done !== false }
    if (a.op === 'update' && a.patch && typeof a.patch === 'object') {
      const patch = PATCH_KEYS.filter((k) => k in a.patch).map((k) => [k, a.patch[k] == null ? null : String(a.patch[k]).slice(0, 300)])
      return patch.length ? { op: 'update', id: a.id, patch: Object.fromEntries(patch) } : null
    }
    return null
  }).filter(Boolean)
}

const auth = await createAuth(cfg.dataDir, HttpError)

// ---- 总结缓存：同一用户、同一范围和写法，用到的条目没变就直接用上次写的（助手会提前在后台写好周报）----
const summaries = new Map()
const SUMMARIES_MAX = 2000

// ---- HTTP ----
async function readJson(req, limit, tooLarge = '一次最长 60 秒') {
  let size = 0
  const chunks = []
  for await (const c of req) {
    size += c.length
    if (size > limit) throw new HttpError(413, tooLarge)
    chunks.push(c)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  } catch {
    throw new HttpError(400, '请求格式不对')
  }
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers })
  res.end(JSON.stringify(body))
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png' }

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost')

  if (url.pathname === '/api/status') return send(res, 200, { asr: asrEnabled, ai: aiEnabled })

  // ---- 账号：注册、登录、退出、我是谁 ----
  if ((url.pathname === '/api/register' || url.pathname === '/api/login') && req.method === 'POST') {
    const body = await readJson(req, 4 * 1024)
    const { user, token } = await auth[url.pathname === '/api/register' ? 'register' : 'login'](body, ipOf(req))
    return send(res, 200, { user }, { 'set-cookie': sessionCookie(req, token) })
  }
  if (url.pathname === '/api/guest' && req.method === 'POST') {
    const { user, token } = await auth.guest(ipOf(req))
    return send(res, 200, { user }, { 'set-cookie': sessionCookie(req, token) })
  }
  if (url.pathname === '/api/logout' && req.method === 'POST') {
    await auth.logout(tokenOf(req))
    return send(res, 200, { ok: true }, { 'set-cookie': sessionCookie(req, null) })
  }

  // 下面的接口都要登录：日程、对话记录各人一份；语音和 AI 会花钱，也不给没登录的人用
  const user = url.pathname.startsWith('/api/') ? auth.userOf(tokenOf(req)) : null
  if (url.pathname.startsWith('/api/') && !user) throw new HttpError(401, '请先登录')
  if (url.pathname === '/api/me') return send(res, 200, { user })
  if (url.pathname === '/api/claim' && req.method === 'POST') {
    return send(res, 200, { user: await auth.claim(user.id, await readJson(req, 4 * 1024)) })
  }
  const st = user && /^\/api\/(parse|turns|summary|items|vocab)\b/.test(url.pathname) ? await storeOf(user.id) : null

  if (url.pathname === '/api/speech' && req.method === 'POST') {
    if (!asrEnabled) throw new HttpError(503, '语音识别还没配置，先打字吧')
    const body = await readJson(req, 4 * 1024 * 1024)
    if (typeof body.audio !== 'string' || body.audio.length < 100) throw new HttpError(400, '没录到声音')
    try {
      return send(res, 200, { text: await recognize(body.audio) })
    } catch (err) {
      console.error('[speech]', err.message)
      throw new HttpError(502, '语音识别失败，请再说一遍或改用打字')
    }
  }

  if (url.pathname === '/api/parse' && req.method === 'POST') {
    if (!aiEnabled) throw new HttpError(503, 'AI 未配置')
    const body = await readJson(req, 512 * 1024, `内容太长了，一次最多 ${MAX_IMPORT} 字`)
    // 粘贴的聊天记录、会议纪要可以很长
    const inputMode = ['voice', 'chat'].includes(body.inputMode) ? body.inputMode : 'text'
    const text = String(body.text ?? '').trim().slice(0, inputMode === 'chat' ? MAX_IMPORT : 500)
    if (!text) throw new HttpError(400, '说点什么吧')
    // 日期和时间用浏览器本地的，和日历显示保持一致
    const today = DATE_RE.test(body.today) ? body.today : new Date().toISOString().slice(0, 10)
    const time = TIME_RE.test(body.time) ? body.time : '12:00'
    // 上一句（几分钟内说的）和它刚动过的条目："不对，是周四"这类话要靠它
    const prevIds = Array.isArray(body.prevIds) ? body.prevIds.filter((id) => ID_RE.test(id)).slice(0, 20) : []
    const input = {
      text, today, time,
      inputMode,
      ctx: buildContext(st.items, today, prevIds),
      prevText: String(body.prevText ?? '').trim().slice(0, 500),
      vocab: vocabForPrompt(st.vocab),
    }
    let output
    try {
      output = await aiParse(cfg.ai, input)
    } catch (err) {
      console.error('[parse]', err.message)
      throw new HttpError(502, 'AI 解析失败')
    }
    // 词库自己长：说了"记住"的；打字、导入的内容里的专有名词（语音的可能本身就听错了，不收）
    if (output.remember || output.terms.length) {
      if (output.remember) vocabAdd(st.vocab, output.remember, 'say')
      if (output.terms.length) vocabAdd(st.vocab, { words: output.terms }, inputMode === 'chat' ? 'import' : 'text')
      await st.saveVocab()
    }
    const parseId = randomUUID()
    logParse({ type: 'parse', id: parseId, uid: user.id, model: cfg.ai.model, input, output })
    return send(res, 200, { ...output, parseId })
  }

  const fb = url.pathname.match(/^\/api\/parse\/([\w-]{8,64})\/feedback$/)
  if (fb && req.method === 'POST') {
    const body = await readJson(req, 64 * 1024)
    if (!OUTCOMES.includes(body.outcome)) throw new HttpError(400, '请求格式不对')
    logParse({ type: 'feedback', id: fb[1], uid: user.id, outcome: body.outcome, final: cleanFinal(body.final) })
    return send(res, 200, { ok: true })
  }

  if (url.pathname === '/api/turns') {
    if (req.method === 'GET') {
      const limit = Math.min(Number(url.searchParams.get('limit')) || 50, MAX_TURNS)
      return send(res, 200, { turns: st.turns.slice(-limit).reverse() })
    }
    if (req.method === 'POST') {
      // 同一句话先存一次，撤销后再存一次：按 id 覆盖
      const turn = cleanTurn(await readJson(req, 32 * 1024))
      const idx = st.turns.findIndex((t) => t.id === turn.id)
      if (idx >= 0) st.turns[idx] = turn
      else st.turns = [...st.turns, turn].slice(-MAX_TURNS)
      await st.saveTurns()
      return send(res, 200, { ok: true })
    }
  }

  // 词库：GET 看全部；POST 加（words / fixes / keep，可以一次几样）、删（remove）、从以前的记录里找（scan）
  if (url.pathname === '/api/vocab') {
    if (req.method === 'GET') return send(res, 200, { vocab: st.vocab })
    if (req.method === 'POST') {
      const body = await readJson(req, 16 * 1024)
      if (body.op === 'remove') {
        const w = cleanWord(body.w)
        if (body.type === 'fix') st.vocab.fixes = st.vocab.fixes.filter((f) => f.from !== w)
        else if (body.type === 'keep') st.vocab.keep = st.vocab.keep.filter((k) => k.w !== w)
        else st.vocab.words = st.vocab.words.filter((x) => x.w !== w)
      } else if (body.op === 'scan') {
        if (!aiEnabled) throw new HttpError(503, 'AI 未配置')
        // 只看打出来的字（打字、导入、手动），语音记的可能本身就是错字
        const typed = st.items.filter((i) => (historyOf(i)[0]?.via ?? 'manual') !== 'voice')
        const texts = typed.slice(-800).map((i) => [i.title, i.note].filter(Boolean).join('：'))
        if (!texts.length) throw new HttpError(400, '还没有打字或导入的记录')
        let terms
        try { terms = await aiTerms(cfg.ai, texts) } catch (err) {
          console.error('[vocab]', err.message)
          throw new HttpError(502, '没找成，再试一次')
        }
        const before = st.vocab.words.length
        vocabAdd(st.vocab, { words: terms.filter((w) => !st.vocab.words.some((x) => x.w === w)) }, 'items')
        await st.saveVocab()
        return send(res, 200, { vocab: st.vocab, added: st.vocab.words.length - before })
      } else {
        vocabAdd(st.vocab, { words: cleanWords(body.words), fixes: cleanFixes(body.fixes), keep: cleanWords(body.keep) }, body.src)
      }
      await st.saveVocab()
      return send(res, 200, { vocab: st.vocab })
    }
  }

  // 总结：一段时间（或某件事）的全部条目连同备注交给模型写；带上一版和要求就是改写
  if (url.pathname === '/api/summary' && req.method === 'POST') {
    if (!aiEnabled) throw new HttpError(503, 'AI 未配置')
    const body = await readJson(req, 64 * 1024)
    const spec = cleanSummarySpec(body)
    if (!spec) throw new HttpError(400, '时间范围不对')
    const today = DATE_RE.test(body.today) ? body.today : new Date().toISOString().slice(0, 10)
    const picked = pickForSummary(st.items, spec)
    const str = (v, n) => String(v ?? '').trim().slice(0, n)
    const ids = picked.list.map((i) => i.id)
    const ask = str(body.ask, 500), previous = str(body.previous, 8000), instruction = str(body.instruction, 300)
    // 只缓存点按钮、助手提醒这种没有原话的；说的话里可能带要求，改写更不能用旧的
    const key = ask || previous ? null : [user.id, spec.from, spec.to, spec.style, spec.topic, spec.keywords.join('/')].join('|')
    const sig = [today, ...[...picked.list, ...picked.after].map((i) => `${i.id}:${i.updatedAt}`)].join()
    const hit = key && summaries.get(key)
    if (hit?.sig === sig) return send(res, 200, { text: hit.text, ids })
    try {
      const text = await aiSummary(cfg.ai, { ...spec, ...picked, today, ask, previous, instruction })
      if (key) {
        summaries.delete(key)
        summaries.set(key, { sig, text })
        if (summaries.size > SUMMARIES_MAX) summaries.delete(summaries.keys().next().value)
      }
      return send(res, 200, { text, ids })
    } catch (err) {
      console.error('[summary]', err.message)
      throw new HttpError(502, '总结生成失败，再试一次')
    }
  }

  // 日程：GET 全部；POST 新增若干条；PATCH / DELETE 单条
  if (url.pathname === '/api/items') {
    if (req.method === 'GET') return send(res, 200, { items: st.items })
    if (req.method === 'POST') {
      const body = await readJson(req, 1024 * 1024, '内容太长了')
      const incoming = Array.isArray(body.items) ? body.items : []
      if (!incoming.length) throw new HttpError(400, '没有要保存的内容')
      if (st.items.length + incoming.length > MAX_ITEMS) throw new HttpError(507, '条目太多了，先删掉一些旧的')
      const known = new Set(st.items.map((i) => i.id))
      // 同一个 id 再传一次（重试、旧数据迁移）就跳过，不重复保存
      const added = incoming
        .filter((raw) => raw && ID_RE.test(raw.id) && !known.has(raw.id))
        .map((raw) => cleanStored(raw, null, body.via ?? { mode: raw.original ? 'text' : 'manual', text: raw.original }))
      st.items.push(...added)
      await st.saveItems()
      return send(res, 200, { items: added })
    }
  }
  const one = url.pathname.match(/^\/api\/items\/([\w-]{8,64})$/)
  if (one && (req.method === 'PATCH' || req.method === 'DELETE')) {
    const idx = st.items.findIndex((i) => i.id === one[1])
    if (idx < 0) throw new HttpError(404, '这条已经不在了')
    if (req.method === 'DELETE') {
      st.items.splice(idx, 1)
      await st.saveItems()
      return send(res, 200, { ok: true })
    }
    const body = await readJson(req, 64 * 1024)
    const { via, ...patch } = body
    st.items[idx] = cleanStored(patch, st.items[idx], via)
    await st.saveItems()
    return send(res, 200, { item: st.items[idx] })
  }

  if (url.pathname.startsWith('/api/')) throw new HttpError(404, '没有这个接口')

  // 静态文件
  const path = normalize(join(PUBLIC, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname)))
  if (!path.startsWith(PUBLIC)) throw new HttpError(403, 'forbidden')
  try {
    const file = await readFile(path)
    // 页面不让浏览器缓存（微信内置浏览器缓存很凶），重新部署后打开就是新版
    res.writeHead(200, { 'content-type': TYPES[extname(path)] || 'application/octet-stream', ...(extname(path) === '.html' ? { 'cache-control': 'no-cache' } : {}) })
    res.end(file)
  } catch {
    res.writeHead(404).end('not found')
  }
}


createServer((req, res) => {
  handle(req, res).catch((err) => {
    if (!err.status) console.error('[error]', err)
    send(res, err.status || 500, { error: err.status ? err.message : '服务出错了' })
  })
}).listen(cfg.port, () => {
  console.log(`DayPlan → http://localhost:${cfg.port}`)
  console.log(`  数据：${cfg.dataDir}（${auth.userCount()} 个用户）`)
  console.log(`  语音识别：${asrEnabled ? '百度' + (cfg.asr.pro ? '极速版' : '标准版') : '未配置（只能打字）'}`)
  console.log(`  AI 解析：${aiEnabled ? cfg.ai.model : '未配置（本地规则解析）'}`)
  console.log(`  解析记录：${cfg.parseLog ? logFile : '已关闭（PARSE_LOG=off）'}`)
})
