// 账号：用户名 + 密码，开放注册；也可以不注册直接体验（游客账号，没有用户名密码，之后可以注册把数据留下）。登录后发一个随机令牌放在 HttpOnly cookie 里，服务端只存它的哈希。
// 用户在 data/users.json，登录状态在 data/sessions.json；各人的日程在 data/u/<用户 id>/（server.mjs 管）。

import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { join } from 'node:path'

const scryptAsync = promisify(scrypt)

export const COOKIE = 'dp_session'
const SESSION_DAYS = 60
const MAX_USERS = 1000 // 开放注册：限制总数，防止被批量注册写满磁盘
// 中英文、数字、下划线、横线，2–20 个字
export const NAME_RE = /^[\p{Script=Han}A-Za-z0-9_-]{2,20}$/u

/** 先写临时文件再改名，写到一半断电也不会留下坏文件；连续改动合并成一次写 */
export function makeSaver(file, snapshot) {
  let dirty = false, writing = null
  return function save() {
    dirty = true
    if (writing) return writing
    writing = (async () => {
      while (dirty) {
        dirty = false
        const tmp = file + '.tmp'
        await writeFile(tmp, JSON.stringify(snapshot()))
        await rename(tmp, file)
      }
    })().finally(() => { writing = null })
    return writing
  }
}

const sha = (s) => createHash('sha256').update(s).digest('hex')

async function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  const key = await scryptAsync(password, salt, 64)
  return { salt, hash: key.toString('hex') }
}

// ---- 防暴力尝试：按 IP 计数，内存里，重启清零 ----
function limiter(max, windowMs) {
  const hits = new Map()
  return {
    blocked(ip) {
      const h = hits.get(ip)
      return !!h && Date.now() - h.start < windowMs && h.n >= max
    },
    hit(ip) {
      const h = hits.get(ip)
      if (!h || Date.now() - h.start >= windowMs) hits.set(ip, { start: Date.now(), n: 1 })
      else h.n++
      if (hits.size > 10_000) hits.clear()
    },
  }
}
const loginFails = limiter(10, 15 * 60_000)
const signups = limiter(5, 60 * 60_000)
const guests = limiter(10, 60 * 60_000)

export async function createAuth(dataDir, HttpError) {
  await mkdir(dataDir, { recursive: true })
  const usersFile = join(dataDir, 'users.json')
  const sessionsFile = join(dataDir, 'sessions.json')
  let users = existsSync(usersFile) ? JSON.parse(await readFile(usersFile, 'utf8')).users ?? [] : []
  let sessions = existsSync(sessionsFile) ? JSON.parse(await readFile(sessionsFile, 'utf8')).sessions ?? [] : []
  sessions = sessions.filter((s) => s.exp > Date.now())
  const saveUsers = makeSaver(usersFile, () => ({ users }))
  const saveSessions = makeSaver(sessionsFile, () => ({ sessions }))

  // 游客没有用户名密码，不参与登录和重名检查
  const findByName = (name) => users.find((u) => !u.guest && u.name.toLowerCase() === name.toLowerCase())
  const pub = (u) => ({ id: u.id, name: u.name, ...(u.guest && { guest: true }) })

  function check(name, password) {
    name = String(name ?? '').trim()
    password = String(password ?? '')
    if (!NAME_RE.test(name)) throw new HttpError(400, '用户名 2–20 个字，可以用中文、字母、数字、_ 和 -')
    if (password.length < 6 || password.length > 200) throw new HttpError(400, '密码至少 6 位')
    return { name, password }
  }

  async function startSession(user) {
    const token = randomBytes(32).toString('base64url')
    sessions = [...sessions.filter((s) => s.exp > Date.now()), { h: sha(token), uid: user.id, exp: Date.now() + SESSION_DAYS * 86_400_000 }]
    await saveSessions()
    return token
  }

  return {
    userCount: () => users.length,

    async register(body, ip) {
      const { name, password } = check(body.name, body.password)
      if (signups.blocked(ip)) throw new HttpError(429, '注册太频繁，过一会儿再试')
      if (findByName(name)) throw new HttpError(409, '这个用户名已经有人用了')
      if (users.length >= MAX_USERS) throw new HttpError(507, '注册人数已满')
      signups.hit(ip)
      const user = { id: randomUUID(), name, ...(await hashPassword(password)), createdAt: Date.now() }
      users = [...users, user]
      await saveUsers()
      return { user: pub(user), token: await startSession(user) }
    },

    /** 不注册直接体验：建一个游客账号并登录 */
    async guest(ip) {
      if (guests.blocked(ip)) throw new HttpError(429, '体验太频繁，过一会儿再试')
      if (users.length >= MAX_USERS) throw new HttpError(507, '人数已满')
      guests.hit(ip)
      const user = { id: randomUUID(), name: '游客', guest: true, createdAt: Date.now() }
      users = [...users, user]
      await saveUsers()
      return { user: pub(user), token: await startSession(user) }
    },

    /** 游客注册：给当前账号设上用户名密码，日程原样留下 */
    async claim(uid, body) {
      const { name, password } = check(body.name, body.password)
      const user = users.find((u) => u.id === uid)
      if (!user?.guest) throw new HttpError(400, '已经注册过了')
      if (findByName(name)) throw new HttpError(409, '这个用户名已经有人用了')
      const { guest, ...rest } = user
      const claimed = { ...rest, name, ...(await hashPassword(password)) }
      users = users.map((u) => (u.id === uid ? claimed : u))
      await saveUsers()
      return pub(claimed)
    },

    async login(body, ip) {
      if (loginFails.blocked(ip)) throw new HttpError(429, '试错太多次，15 分钟后再试')
      const name = String(body.name ?? '').trim(), password = String(body.password ?? '')
      const user = findByName(name)
      // 用户不存在也算一次哈希，回应时间不暴露用户名是否存在
      const { hash } = await hashPassword(password, user?.salt ?? 'x'.repeat(32))
      if (!user || !timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(user.hash, 'hex'))) {
        loginFails.hit(ip)
        throw new HttpError(401, '用户名或密码不对')
      }
      return { user: pub(user), token: await startSession(user) }
    },

    async logout(token) {
      if (!token) return
      const h = sha(token)
      sessions = sessions.filter((s) => s.h !== h)
      await saveSessions()
    },

    /** cookie 里的令牌 → 用户；没登录或过期返回 null */
    userOf(token) {
      if (!token) return null
      const h = sha(token)
      const s = sessions.find((x) => x.h === h && x.exp > Date.now())
      const u = s && users.find((x) => x.id === s.uid)
      return u ? pub(u) : null
    },
  }
}

export function tokenOf(req) {
  const m = (req.headers.cookie ?? '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]+)`))
  return m?.[1] ?? null
}

/** 经过 Caddy 时是 HTTPS（它会带上 X-Forwarded-Proto），cookie 加 Secure；本机直接跑 http 时不加 */
export function sessionCookie(req, token) {
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''
  return token
    ? `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86_400}${secure}`
    : `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`
}

/** 客户端 IP：Caddy 把真实地址追加在 X-Forwarded-For 最后（前面的可能是客户端伪造的） */
export function ipOf(req) {
  const xff = String(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  return xff.at(-1) || req.socket.remoteAddress || ''
}
