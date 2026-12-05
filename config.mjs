// 配置：读 .env（不覆盖已有环境变量）。server.mjs 和 eval.mjs 共用。

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = fileURLToPath(new URL('.', import.meta.url))

const envFile = join(ROOT, '.env')
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/)
    if (!m || process.env[m[1]] !== undefined) continue
    process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2')
  }
}
const env = process.env

export const cfg = {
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
  // 解析记录：每次 AI 解析的输入输出 + 你最后保存的结果，eval.mjs 拿它当评测集
  parseLog: env.PARSE_LOG !== 'off',
}
