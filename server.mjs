// DayPlan 服务：静态页面 + 日程存储 + 语音识别 / AI 解析代理（零依赖，Node 18+）
// 密钥只在服务端：百度语音、DeepSeek 都不能从浏览器直接调。
// 语音与解析的做法移植自 DayMate（apps/server/src/asr/baidu.ts、ai/llm.ts、modules/assistant/prompt.ts），按极简需求裁剪。

import { createServer } from 'node:http'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('.', import.meta.url))
const PUBLIC = join(ROOT, 'public')

// ---- 读 .env（不覆盖已有环境变量）----
const envFile = join(ROOT, '.env')
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/)
    if (!m || process.env[m[1]] !== undefined) continue
    process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2')
  }
}
const env = process.env
const cfg = {
  port: Number(env.PORT) || 3501,
  dataDir: env.DATA_DIR || join(ROOT, 'data'),
  asr: {
    apiKey: env.BAIDU_ASR_API_KEY || '',
    secretKey: env.BAIDU_ASR_SECRET_KEY || '',
    pro: env.BAIDU_ASR_MODE === 'pro',
  },
  ai: {
    baseUrl: (env.AI_BASE_URL || 'https://api.deepseek.com').replace(/\/+$/, ''),
    apiKey: env.AI_API_KEY || '',
    model: env.AI_MODEL_PARSE || 'deepseek-chat',
    timeoutMs: Number(env.AI_TIMEOUT_MS) || 30_000,
  },
}
const asrEnabled = !!(cfg.asr.apiKey && cfg.asr.secretKey)
const aiEnabled = !!cfg.ai.apiKey

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

// ---- 日程存储：所有设备共用一个 JSON 文件（数据量小，全量放内存，改动后整体落盘）----
// 没有账号：拿到网址的人都能读写，所以限制条数，防止把磁盘写满
const MAX_ITEMS = 10_000
const dataFile = join(cfg.dataDir, 'items.json')
let items = []
let dirty = false
let writing = null

async function loadItems() {
  await mkdir(cfg.dataDir, { recursive: true })
  if (!existsSync(dataFile)) return
  const data = JSON.parse(await readFile(dataFile, 'utf8'))
  items = Array.isArray(data.items) ? data.items : []
}

/** 先写临时文件再改名，写到一半断电也不会留下坏文件；连续改动合并成一次写 */
function saveItems() {
  dirty = true
  if (writing) return writing
  writing = (async () => {
    while (dirty) {
      dirty = false
      const tmp = dataFile + '.tmp'
      await writeFile(tmp, JSON.stringify({ items }))
      await rename(tmp, dataFile)
    }
  })().finally(() => { writing = null })
  return writing
}

const ID_RE = /^[\w-]{8,64}$/

/** 客户端传来的条目：只留认识的字段，格式不对就拒绝 */
function cleanStored(raw, existing) {
  const base = cleanItem({ ...existing, ...raw }, existing?.date)
  if (!base || !DATE_RE.test(base.date)) throw new HttpError(400, '标题和日期不能空')
  return {
    id: existing?.id ?? raw.id,
    ...base,
    original: String(raw.original ?? existing?.original ?? '').slice(0, 1000),
    done: typeof raw.done === 'boolean' ? raw.done : !!existing?.done,
    createdAt: existing?.createdAt ?? (Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now()),
    updatedAt: Date.now(),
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

// ---- AI 解析：系统提示词固定不变（前缀缓存），变化的内容都放用户消息 ----
const SYSTEM_PROMPT = `你是极简日历 DayPlan 的解析器。把用户的一句话拆成若干条日历条目，只输出一个 json 对象。

## 输出格式（json）
{"items":[{"kind":"plan|done|idea","title":"标题","date":"YYYY-MM-DD","time":"HH:mm 或 null","endTime":"HH:mm 或 null","note":"补充信息或空字符串"}],"reply":"一句简短中文确认"}

kind：
- plan：将要做的事、安排、约会、待办（"明天三点开会""周五前交报告"）
- done：已经发生的事（"今天跑了 5 公里""刚和客户聊完"）
- idea：想法、灵感、感受

## 规则
- 日期一律查用户消息里的【日期对照】，不要自己推算星期。一周从周一开始："这周五"是本周五，"下周三"是下周三。
- 24 小时制：下午三点 = 15:00，晚上八点 = 20:00，中午 = 12:00，凌晨两点 = 02:00。
- 只说"上午/下午/晚上"没说几点：09:00 / 14:00 / 19:00。没说时间：time = null。
- endTime 只有用户说了才填（"三点到五点"）。
- 没说日期：plan、done、idea 都默认今天；说了"昨天"就填昨天。"X 前完成"的待办 date 填截止那天。
- title 简短，去掉已经单独填了的日期和时间："明天下午三点和老王在国贸开会" → "和老王在国贸开会"。
- 一句话里有几件事就输出几项。
- 语音输入可能有同音错字，按最合理的意思理解。不要编造用户没说的信息。
- reply 一句话，比如"好的：明天 15:00 和老王开会；周五前交季度报告。"。完全听不懂时 items 为空数组，reply 说明没听懂。`

const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

function addDays(key, n) {
  const d = new Date(key + 'T00:00:00Z')
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}
const weekdayOf = (key) => new Date(key + 'T00:00:00Z').getUTCDay()

/** 当前时间 + 上周到下下周的日期对照：模型查表，不自己推算星期 */
function buildUserMessage(text, today, time, inputMode) {
  const monday = addDays(today, -((weekdayOf(today) + 6) % 7))
  const offset = (weekdayOf(today) + 6) % 7
  const names = { [-1]: '（昨天）', 0: '（今天）', 1: '（明天）', 2: '（后天）' }
  const lines = []
  for (let i = -7; i < 21; i++) {
    const d = addDays(monday, i)
    const week = i < 0 ? '上周' : i < 7 ? '本周' : i < 14 ? '下周' : '下下周'
    lines.push(`${d} ${WEEK[weekdayOf(d)]} ${week}${names[i - offset] ?? ''}`)
  }
  return [
    `【现在】${today} ${WEEK[weekdayOf(today)]} ${time}`,
    `【日期对照】\n${lines.join('\n')}`,
    `【输入方式】${inputMode === 'voice' ? '语音（可能有同音错字）' : '打字'}`,
    `【用户的话】${text}`,
  ].join('\n')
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

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/

/** 只留格式正确的字段，坏数据不进日历 */
function cleanItem(raw, today) {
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
  return {
    kind: ['plan', 'done', 'idea'].includes(raw.kind) ? raw.kind : 'plan',
    title,
    date: DATE_RE.test(raw.date) ? raw.date : today,
    time,
    endTime: time ? fixTime(raw.endTime) : null,
    note: String(raw.note ?? '').trim().slice(0, 300),
  }
}

async function aiParse(text, today, time, inputMode) {
  const res = await fetch(`${cfg.ai.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.ai.apiKey}` },
    body: JSON.stringify({
      model: cfg.ai.model,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: buildUserMessage(text, today, time, inputMode) },
      ],
      response_format: { type: 'json_object' },
      temperature: 0.2,
      max_tokens: 1200,
    }),
    signal: AbortSignal.timeout(cfg.ai.timeoutMs),
  })
  const json = await res.json().catch(() => null)
  if (!res.ok || !json) throw new Error(`模型接口 ${res.status}：${json?.error?.message ?? '无响应'}`)
  const data = parseJsonLoose(json.choices?.[0]?.message?.content ?? '')
  const items = (Array.isArray(data.items) ? data.items : []).map((it) => cleanItem(it, today)).filter(Boolean)
  return { items, reply: typeof data.reply === 'string' ? data.reply : '' }
}

// ---- HTTP ----
async function readJson(req, limit) {
  let size = 0
  const chunks = []
  for await (const c of req) {
    size += c.length
    if (size > limit) throw new HttpError(413, '一次最长 60 秒')
    chunks.push(c)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  } catch {
    throw new HttpError(400, '请求格式不对')
  }
}

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png' }

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost')

  if (url.pathname === '/api/status') return send(res, 200, { asr: asrEnabled, ai: aiEnabled })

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
    const body = await readJson(req, 64 * 1024)
    const text = String(body.text ?? '').trim().slice(0, 500)
    if (!text) throw new HttpError(400, '说点什么吧')
    // 日期和时间用浏览器本地的，和日历显示保持一致
    const today = DATE_RE.test(body.today) ? body.today : new Date().toISOString().slice(0, 10)
    const time = TIME_RE.test(body.time) ? body.time : '12:00'
    try {
      return send(res, 200, await aiParse(text, today, time, body.inputMode))
    } catch (err) {
      console.error('[parse]', err.message)
      throw new HttpError(502, 'AI 解析失败')
    }
  }

  // 日程：GET 全部；POST 新增若干条；PATCH / DELETE 单条
  if (url.pathname === '/api/items') {
    if (req.method === 'GET') return send(res, 200, { items })
    if (req.method === 'POST') {
      const body = await readJson(req, 256 * 1024)
      const incoming = Array.isArray(body.items) ? body.items : []
      if (!incoming.length) throw new HttpError(400, '没有要保存的内容')
      if (items.length + incoming.length > MAX_ITEMS) throw new HttpError(507, '条目太多了，先删掉一些旧的')
      const known = new Set(items.map((i) => i.id))
      // 同一个 id 再传一次（重试、旧数据迁移）就跳过，不重复保存
      const added = incoming
        .filter((raw) => raw && ID_RE.test(raw.id) && !known.has(raw.id))
        .map((raw) => cleanStored(raw))
      items.push(...added)
      await saveItems()
      return send(res, 200, { items: added })
    }
  }
  const one = url.pathname.match(/^\/api\/items\/([\w-]{8,64})$/)
  if (one && (req.method === 'PATCH' || req.method === 'DELETE')) {
    const idx = items.findIndex((i) => i.id === one[1])
    if (idx < 0) throw new HttpError(404, '这条已经不在了')
    if (req.method === 'DELETE') {
      items.splice(idx, 1)
      await saveItems()
      return send(res, 200, { ok: true })
    }
    const body = await readJson(req, 64 * 1024)
    items[idx] = cleanStored(body, items[idx])
    await saveItems()
    return send(res, 200, { item: items[idx] })
  }

  if (url.pathname.startsWith('/api/')) throw new HttpError(404, '没有这个接口')

  // 静态文件
  const path = normalize(join(PUBLIC, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname)))
  if (!path.startsWith(PUBLIC)) throw new HttpError(403, 'forbidden')
  try {
    const file = await readFile(path)
    res.writeHead(200, { 'content-type': TYPES[extname(path)] || 'application/octet-stream' })
    res.end(file)
  } catch {
    res.writeHead(404).end('not found')
  }
}

// 数据文件读不出来就直接退出，不能用空数据覆盖掉它
await loadItems()

createServer((req, res) => {
  handle(req, res).catch((err) => {
    if (!err.status) console.error('[error]', err)
    send(res, err.status || 500, { error: err.status ? err.message : '服务出错了' })
  })
}).listen(cfg.port, () => {
  console.log(`DayPlan → http://localhost:${cfg.port}`)
  console.log(`  数据：${dataFile}（${items.length} 条）`)
  console.log(`  语音识别：${asrEnabled ? '百度' + (cfg.asr.pro ? '极速版' : '标准版') : '未配置（只能打字）'}`)
  console.log(`  AI 解析：${aiEnabled ? cfg.ai.model : '未配置（本地规则解析）'}`)
})
