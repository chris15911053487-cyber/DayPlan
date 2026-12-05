// DayPlan 服务：静态页面 + 日程存储 + 语音识别 / AI 解析代理（零依赖，Node 18+）
// 密钥只在服务端：百度语音、DeepSeek 都不能从浏览器直接调。
// 语音与解析的做法移植自 DayMate（apps/server/src/asr/baidu.ts、ai/llm.ts、modules/assistant/prompt.ts），按极简需求裁剪。
// 配置在 config.mjs，和模型打交道的部分在 ai.mjs（eval.mjs 也用）。

import { createServer } from 'node:http'
import { appendFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { extname, join, normalize } from 'node:path'
import { ROOT, cfg } from './config.mjs'
import { DATE_RE, TIME_RE, addDays, aiParse, aiReview, buildContext, cleanItem, weekdayOf } from './ai.mjs'

const PUBLIC = join(ROOT, 'public')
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
    original: String(raw.original ?? existing?.original ?? '').slice(0, 2000),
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

// ---- 周回顾：同一周的条目没变就用上次生成的 ----
const reviews = new Map()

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
    // 粘贴的聊天记录可以长一些
    const inputMode = ['voice', 'chat'].includes(body.inputMode) ? body.inputMode : 'text'
    const text = String(body.text ?? '').trim().slice(0, inputMode === 'chat' ? 6000 : 500)
    if (!text) throw new HttpError(400, '说点什么吧')
    // 日期和时间用浏览器本地的，和日历显示保持一致
    const today = DATE_RE.test(body.today) ? body.today : new Date().toISOString().slice(0, 10)
    const time = TIME_RE.test(body.time) ? body.time : '12:00'
    // 上一句（几分钟内说的）和它刚动过的条目："不对，是周四"这类话要靠它
    const prevIds = Array.isArray(body.prevIds) ? body.prevIds.filter((id) => ID_RE.test(id)).slice(0, 20) : []
    const input = {
      text, today, time,
      inputMode,
      ctx: buildContext(items, today, prevIds),
      prevText: String(body.prevText ?? '').trim().slice(0, 500),
    }
    let output
    try {
      output = await aiParse(cfg.ai, input)
    } catch (err) {
      console.error('[parse]', err.message)
      throw new HttpError(502, 'AI 解析失败')
    }
    const parseId = randomUUID()
    logParse({ type: 'parse', id: parseId, model: cfg.ai.model, input, output })
    return send(res, 200, { ...output, parseId })
  }

  const fb = url.pathname.match(/^\/api\/parse\/([\w-]{8,64})\/feedback$/)
  if (fb && req.method === 'POST') {
    const body = await readJson(req, 64 * 1024)
    if (!OUTCOMES.includes(body.outcome)) throw new HttpError(400, '请求格式不对')
    logParse({ type: 'feedback', id: fb[1], outcome: body.outcome, final: cleanFinal(body.final) })
    return send(res, 200, { ok: true })
  }

  if (url.pathname === '/api/review' && req.method === 'POST') {
    if (!aiEnabled) throw new HttpError(503, 'AI 未配置')
    const body = await readJson(req, 4 * 1024)
    const week = String(body.weekStart ?? '')
    if (!DATE_RE.test(week) || weekdayOf(week) !== 1) throw new HttpError(400, '请求格式不对')
    const end = addDays(week, 6)
    const list = items.filter((i) => i.date >= week && i.date <= end)
    if (!list.length) throw new HttpError(400, '这周还没有记录')
    const sig = list.map((i) => `${i.id}:${i.updatedAt}`).sort().join()
    const hit = reviews.get(week)
    if (hit?.sig === sig) return send(res, 200, { text: hit.text })
    try {
      const text = await aiReview(cfg.ai, week, list)
      reviews.set(week, { sig, text })
      return send(res, 200, { text })
    } catch (err) {
      console.error('[review]', err.message)
      throw new HttpError(502, '周回顾生成失败')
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
  console.log(`  解析记录：${cfg.parseLog ? logFile : '已关闭（PARSE_LOG=off）'}`)
})
