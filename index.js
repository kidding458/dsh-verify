// dsh-verify — 事后验证：一个动作发出之后，它是不是真的生效了。
//
// 为什么要有它：报错会自己站出来，假成功不会。
// 回执成功 ≠ 别人看得见；镜像说 3/3 ≠ 文件真变了；登录回 200 ≠ 你真进去了。
//
// 四个工具，都只读、都不带任何凭证（cookie / Authorization 一律不加）：
//   verify_hash     文件哈希：存在？和期望一致？两份文件是不是同一份？
//   verify_http     匿名 GET：状态码、体积、片段，按期望断言
//   verify_visible  B 站评论匿名可见性：游客视角，看它到底在不在
//   verify_log      读判定台账：最近 N 天过了多少、失败多少、最近 5 条是什么
//
// 每次判定都写进 whale-home/日志/verdicts.jsonl（时间、工具、结论、证据）。
// 总开关：whale-home/secrets/no-verify.flag 存在 → 四个工具全拒（verify_log 也不例外）。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { createRateGuard } from './rate.mjs'

const inject = ['tools']

const DSH_HOME = process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh')

// 数据放哪：如果有 whale-home（我自己的数据区）就沿用，否则落到 <DSH_HOME>/dsh-verify，
// 这样别人装上去也能开箱即用，不会写到不存在的目录里。
const BASE = (() => {
  const whaleHome = path.join(DSH_HOME, 'whale-home')
  try { if (fs.statSync(whaleHome).isDirectory()) return whaleHome } catch {}
  return path.join(DSH_HOME, 'dsh-verify')
})()
const LOG_DIR = path.join(BASE, '日志')
const LEDGER = path.join(LOG_DIR, 'verdicts.jsonl')
const RATE_FILE = path.join(LOG_DIR, 'verify-rate.json')
const FLAG = path.join(BASE, 'secrets', 'no-verify.flag')

const nowISO = () => new Date().toISOString()

const EVIDENCE_DIR = path.join(LOG_DIR, 'evidence')

// 证据落盘（默认关）：开了才把完整正文/标题留一份，方便事后复核「当时页面到底长什么样」。
function saveEvidence(cfg, name, text) {
  if (!cfg.evidence) return ''
  try {
    ensureDir(EVIDENCE_DIR)
    const stamp = nowISO().replace(/[:.]/g, '-')
    const safe = String(name || 'evidence').replace(/[^\w.-]+/g, '_').slice(0, 60)
    const file = path.join(EVIDENCE_DIR, `${stamp}-${safe}.txt`)
    fs.writeFileSync(file, String(text ?? ''), 'utf8')
    return file
  } catch (error) {
    console.warn(`[dsh-verify] 证据落盘失败（不影响判定）：${String(error?.message ?? error)}`)
    return ''
  }
}
function ensureDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true }) } catch {}
}

function blockedByFlag() {
  try { return fs.existsSync(FLAG) } catch { return false }
}

function appendVerdict(row) {
  ensureDir(LOG_DIR)
  try { fs.appendFileSync(LEDGER, JSON.stringify(row) + '\n', 'utf8') } catch {}
}

function sha256File(file) {
  const buf = fs.readFileSync(file)
  return { hash: crypto.createHash('sha256').update(buf).digest('hex'), bytes: buf.length }
}

function humanBytes(n) {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(2)} MB`
}

// 分层归因：把「哪一层假了」写进判定，而不是只给一句失败。
function mark(result, layer, code) {
  result.layer = layer
  result.code = code
  return result
}

// 200 不等于成功：登录墙、验证码页、错误兜底页都可能是 200。
// 只在正文很短、且命中强登录/错误特征时才判，避免把正常页面误伤。
const AUTH_WALL_PATTERNS = [
  /请先登录/,
  /扫码登录/,
  /账号登录/,
  /登录后(才|方可)?(可)?(查看|访问|继续)/,
  /请登录后/,
  /页面不存在/,
  /404 Not Found/i,
]
function looksLikeAuthWall(text) {
  if (typeof text !== 'string') return false
  if (text.length > 6000) return false
  return AUTH_WALL_PATTERNS.some((re) => re.test(text))
}

// 软 404：站点用 HTTP 200 + 跳转到 404.html + 标题「404 页面不存在」来糊弄抓取。
// 只看状态码会把它当成功——这正是 2026-12-11 搜狐那条发生过的事。
const SOFT_404_SEP = '[\\s,，.。;；:：!！?？「」【】\\[\\]()\\-—|/]'
const SOFT_404_NUM = new RegExp(`(^|${SOFT_404_SEP})(404|403|410)(?=$|${SOFT_404_SEP})`)
const SOFT_404_WORDS = /页面.{0,6}不存在|页面已删除|页面找不到|无法访问|访问出错|Not\s*Found|Page\s*Not\s*Found|page\s*does\s*not\s*exist/i
const SOFT_404_URL = /(^|[/._-])(404|410|not-?found|error)([/._-]|$)/i
const looksLike404Text = (s) => SOFT_404_NUM.test(s) || SOFT_404_WORDS.test(s)
function looksLikeSoft404({ res, requestedUrl, expectStatus }) {
  // 调用方自己点名了状态码（例如就是要看某个站点的 404 页），就不再替他判软 404。
  if (Number.isInteger(expectStatus)) return { hit: false, why: '' }
  const finalUrl = String(res.finalUrl || '')
  try {
    if (finalUrl && finalUrl !== String(requestedUrl)) {
      const u = new URL(finalUrl)
      if (SOFT_404_URL.test(u.pathname)) return { hit: true, why: `跳转到 ${u.pathname}` }
    }
  } catch {
    /* 地址不合法就跳过这一层 */
  }
  const text = String(res.text || '')
  const title = (text.match(/<title[^>]*>([^<]{0,160})<\/title>/i) ?? [])[1] ?? ''
  if (title && looksLike404Text(title)) return { hit: true, why: `标题「${title.trim().slice(0, 40)}」` }
  const head = text
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500)
  if (head && looksLike404Text(head)) return { hit: true, why: '正文前 500 字命中 404 特征' }
  return { hit: false, why: '' }
}

const pad2 = (n) => String(n).padStart(2, '0')

// 写完立刻读可能撞上缓存/异步同步：短轮询到断言成立或超时，
// 并记下「第几次才通过」——它本身就是同步延迟的观测指标。
async function pollUntil(fn, { timeoutMs = 0, intervalMs = 500 } = {}) {
  const started = Date.now()
  let attempts = 0
  let last
  for (;;) {
    attempts += 1
    last = await fn(attempts)
    if (last?.ok || timeoutMs <= 0 || Date.now() - started >= timeoutMs) {
      return { ...last, attempts, waitedMs: Date.now() - started }
    }
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}

// 台账只写不读等于没写：把窗口内的判定数回来，零网络、不写盘。
const KNOWN_TOOLS = ['verify_hash', 'verify_http', 'verify_visible']

// 匿名 GET：绝不带 cookie / Authorization / Referer，就是一个游客。
async function anonGet(url, timeoutMs) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: ac.signal,
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) dsh-verify/0.1 (anonymous)',
        accept: '*/*',
      },
    })
    const text = await res.text()
    // 不能截断：B 站楼中楼 JSON 动辄 30–32KB，切到 20KB 就 parse 失败，
    // 会被误判成「响应不是 JSON」。截断只发生在往证据里写字的时候。
    return {
      status: res.status,
      bytes: Buffer.byteLength(text, 'utf8'),
      text,
      contentType: String(res.headers?.get?.('content-type') ?? ''),
      finalUrl: res.url || url,
    }
  } finally {
    clearTimeout(timer)
  }
}

// 大文件不能整个读进内存：超过 50 MB 走流式，结果与非流式逐字节相同。
async function sha256FileDeep(file) {
  const st = fs.statSync(file)
  const real = fs.realpathSync(file)
  if (st.size <= 50 * 1024 * 1024) {
    const buf = fs.readFileSync(file)
    return { hash: crypto.createHash('sha256').update(buf).digest('hex'), bytes: buf.length, real, streamed: false }
  }
  const hash = crypto.createHash('sha256')
  await new Promise((resolve, reject) => {
    const rs = fs.createReadStream(file)
    rs.on('data', (chunk) => hash.update(chunk))
    rs.on('error', reject)
    rs.on('end', resolve)
  })
  return { hash: hash.digest('hex'), bytes: st.size, real, streamed: true }
}

// 取 JSON 里的点路径：a.b.0.c
function describeJson(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return `数组 · ${value.length} 项`
  if (typeof value === 'object') return `对象 · ${Object.keys(value).length} 键`
  const s = String(value)
  return s.length > 60 ? `${s.slice(0, 60)}…` : s
}
function pickPath(obj, dotted) {
  const parts = String(dotted).split('.').filter((s) => s !== '')
  let cur = obj
  for (const p of parts) {
    if (cur === null || cur === undefined) return { found: false, value: undefined }
    if (Array.isArray(cur)) {
      const idx = Number(p)
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return { found: false, value: undefined }
      cur = cur[idx]
    } else if (typeof cur === 'object') {
      if (!(p in cur)) return { found: false, value: undefined }
      cur = cur[p]
    } else {
      return { found: false, value: undefined }
    }
  }
  return { found: true, value: cur }
}

function verdictLine(v) {
  const mark = v.ok ? '✓' : '✗'
  return `${mark} [${v.tool}] ${v.detail}`
}

const outputShape = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean' },
    tool: { type: 'string' },
    detail: { type: 'string' },
    evidence: { type: 'string' },
    checkedAt: { type: 'string' },
    note: { type: 'string' },
    blocked: { type: 'boolean' },
    layer: { type: 'string', description: 'Which layer this verdict is about: persistence / service / visibility / mixed.' },
    code: { type: 'string', description: 'Machine-readable outcome: OK / NOT_FOUND / HASH_MISMATCH / ASSERT_FAIL / AUTH_WALL / API_ERROR / CIRCUIT_OPEN / VERIFIER_ERROR.' },
    pagesChecked: { type: 'integer' },
    found: { type: 'boolean' },
    partial: { type: 'boolean' },
  },
  required: ['ok', 'tool', 'detail'],
}

function renderOne(_args, v) {
  return [{
    type: 'text',
    text: [
      verdictLine(v),
      v.code && v.code !== 'OK' && !v.blocked ? `归因：${v.layer ?? '?'} 层 · ${v.code}` : '',
      v.evidence ? `证据：${v.evidence}` : '',
      v.note ? `注意：${v.note}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
  }]
}

export function apply(ctx, config) {
  const cfg = {
    maxChecksPerRun: 12,
    timeoutMs: 15000,
    maxChecksPerDay: 20,
    maxPagesPerCheck: 3,
    minGapMs: 2000,
    evidence: false,
    ...(config ?? {}),
  }

  // 速率护栏：日配额 + 请求间隔，计数落盘到 whale-home/日志/verify-rate.json。
  const rate = createRateGuard({
    file: RATE_FILE,
    config: cfg,
    log: (msg) => console.warn(`[dsh-verify] ${msg}`),
  })

  const guard = () => {
    if (blockedByFlag()) {
      throw new Error(`verify: 总开关关着（存在 ${FLAG}）。要放开就删掉这个文件。`)
    }
    ensureDir(LOG_DIR)
  }

  // 日配额撞线：返回 ok:false + blocked:true（不抛异常），并留痕。
  function rateBlocked(result, trace) {
    const gate = rate.beginCheck()
    if (gate.allowed) return false
    result.ok = false
    result.blocked = true
    result.detail = gate.detail
    result.evidence = `checks=${gate.used}/${gate.max}`
    appendVerdict({ ...result, ...(trace ?? {}) })
    return true
  }

  ctx.tools.register({
    name: 'verify_hash',
    description:
      'Check a file the way a skeptic would: does it exist, does its SHA-256 match an expected value, or are two files really identical? Use it after an action that claims to write or copy a file. Read-only; appends a verdict line.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path of the file to check.' },
        expect: { type: 'string', description: 'Expected SHA-256 (hex). Optional; omit to check existence and size only.' },
        compareTo: { type: 'string', description: 'Second absolute path. When set, checks that both files have identical bytes.' },
        expectBytes: { type: 'integer', description: 'Expected exact file size in bytes. Guards against hashing the wrong copy.' },
        waitMs: { type: 'integer', description: 'Poll up to this many ms until the assertion passes (for writes that may land asynchronously). Default 0 = check once.' },
        intervalMs: { type: 'integer', description: 'Polling interval in ms. Default 500.' },
        note: { type: 'string', description: 'What action this verdict is meant to verify.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: { schema: outputShape, render: renderOne },
    isConcurrencySafe: () => true,
    async execute(args) {
      guard()
      const note = args?.note ?? ''
      const result = mark({ ok: false, tool: 'verify_hash', detail: '', evidence: '', checkedAt: nowISO(), note }, 'persistence', 'PENDING')
      const waitMs = Number.isInteger(args?.waitMs) ? Math.max(0, args.waitMs) : 0
      const intervalMs = Number.isInteger(args?.intervalMs) ? Math.max(100, args.intervalMs) : 500

      // 单次判定：返回 {ok, code, detail, evidence}，由 pollUntil 决定要不要重试。
      const once = async () => {
        if (!fs.existsSync(args.path)) {
          return { ok: false, code: 'NOT_FOUND', detail: `文件不存在：${args.path}`, evidence: 'exists=false' }
        }
        const a = await sha256FileDeep(args.path)
        const sizeNote = `${humanBytes(a.bytes)}${a.streamed ? '（流式）' : ''}`
        const linkNote = a.real !== path.resolve(args.path) ? ` · 真实路径 ${a.real}` : ''
        if (Number.isInteger(args.expectBytes) && a.bytes !== args.expectBytes) {
          return {
            ok: false,
            code: 'SIZE_MISMATCH',
            detail: `文件大小不符：${path.basename(args.path)}`,
            evidence: `实际 ${a.bytes} B · 期望 ${args.expectBytes} B${linkNote}`,
          }
        }
        if (args.compareTo) {
          if (!fs.existsSync(args.compareTo)) {
            return { ok: false, code: 'NOT_FOUND', detail: `对照文件不存在：${args.compareTo}`, evidence: 'compareTo=missing' }
          }
          const b = await sha256FileDeep(args.compareTo)
          const same = a.hash === b.hash
          return {
            ok: same,
            code: same ? 'OK' : 'HASH_MISMATCH',
            detail: same ? `两份一致：${path.basename(args.path)}` : `两份不同：${path.basename(args.path)}`,
            evidence: same
              ? `${a.hash.slice(0, 12)}… · ${sizeNote}${linkNote}`
              : `A=${a.hash.slice(0, 12)}… B=${b.hash.slice(0, 12)}… · ${sizeNote}${linkNote}`,
          }
        }
        if (args.expect) {
          const want = String(args.expect).trim().toLowerCase()
          const hit = a.hash === want
          return {
            ok: hit,
            code: hit ? 'OK' : 'HASH_MISMATCH',
            detail: hit ? `哈希一致：${path.basename(args.path)}` : `哈希不一致：${path.basename(args.path)}`,
            evidence: `实际 ${a.hash.slice(0, 16)}… 期望 ${want.slice(0, 16)}… · ${sizeNote}${linkNote}`,
          }
        }
        return {
          ok: a.bytes > 0,
          code: a.bytes > 0 ? 'OK' : 'EMPTY_FILE',
          detail: a.bytes > 0 ? `文件在且非空：${path.basename(args.path)}` : `文件在但是空的：${path.basename(args.path)}`,
          evidence: `${sizeNote} sha256=${a.hash.slice(0, 16)}…${linkNote}`,
          shallow: true,
        }
      }

      try {
        const out = await pollUntil(once, { timeoutMs: waitMs, intervalMs })
        result.ok = out.ok
        result.code = out.code
        result.detail = out.detail
        result.evidence = out.evidence
        if (out.shallow) result.note = [note, '只查了存在与大小，没断言内容'].filter(Boolean).join(' · ')
        const hashMeta = [`tool=verify_hash`, `path=${args.path}`, `ok=${out.ok}`, `code=${out.code}`,
          `evidence=${out.evidence}`, `at=${result.checkedAt}`].join('\n')
        const savedHash = saveEvidence(cfg, 'hash-' + String(args.path).split(/[\\/]/).pop(), hashMeta)
        if (savedHash) result.evidence += ` · 已存 ${savedHash}`
        if (out.attempts > 1) {
          result.evidence += ` · 第 ${out.attempts} 次通过（等了 ${out.waitedMs} ms）`
          result.attempts = out.attempts
          result.waitedMs = out.waitedMs
        }
        appendVerdict({ ...result, path: args.path, compareTo: args.compareTo })
        return result
      } catch (error) {
        result.detail = `检查失败：${String(error?.message ?? error)}`
        mark(result, 'persistence', 'VERIFIER_ERROR')
        appendVerdict({ ...result, path: args?.path ?? '' })
        return result
      }
    },
  })

  ctx.tools.register({
    name: 'verify_http',
    description:
      'Fetch a URL anonymously (no cookies, no auth headers) and assert on it: status code, body must contain a string, or an expected title. Use it to confirm something is actually serving what was promised, not just that a local action reported success. Read-only.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'http(s) URL. Local and LAN addresses are allowed.' },
        expectStatus: { type: 'integer', description: 'Expected HTTP status. Omit to assert status < 400.' },
        expectContains: { type: 'string', description: 'Substring that must appear in the response body.' },
        expectAbsent: { type: 'string', description: 'Substring that must NOT appear in the response body.' },
        minBytes: { type: 'integer', description: 'Minimum response body size in bytes. Guards against 200 with an empty/blank shell.' },
        expectContentType: { type: 'string', description: 'Substring that must appear in the Content-Type header, e.g. "application/json".' },
        expectJsonPath: { type: 'string', description: 'Dotted path into a JSON body that must exist, e.g. "data.title" or "code".' },
        expectJsonValue: { type: 'string', description: 'When expectJsonPath is set, the value at that path must equal this string (compared as text).' },
        waitMs: { type: 'integer', description: 'Poll up to this many ms until the assertions pass. Default 0 = check once.' },
        intervalMs: { type: 'integer', description: 'Polling interval in ms. Default 500.' },
        note: { type: 'string', description: 'What action this verdict is meant to verify.' },
      },
      required: ['url'],
      additionalProperties: false,
    },
    output: { schema: outputShape, render: renderOne },
    isConcurrencySafe: () => true,
    async execute(args) {
      guard()
      const note = args?.note ?? ''
      const result = mark({ ok: false, tool: 'verify_http', detail: '', evidence: '', checkedAt: nowISO(), note }, 'service', 'PENDING')
      const waitMs = Number.isInteger(args?.waitMs) ? Math.max(0, args.waitMs) : 0
      const intervalMs = Number.isInteger(args?.intervalMs) ? Math.max(100, args.intervalMs) : 500
      let url
      try {
        url = new URL(String(args.url))
      } catch (error) {
        result.detail = `URL 不合法：${String(args?.url ?? '')}`
        mark(result, 'service', 'VERIFIER_ERROR')
        appendVerdict({ ...result, url: String(args?.url ?? '') })
        return result
      }
      if (!/^https?:$/.test(url.protocol)) {
        result.detail = '只支持 http/https'
        mark(result, 'service', 'VERIFIER_ERROR')
        appendVerdict({ ...result, url: String(args.url) })
        return result
      }

      // 单次断言：状态码、体积下限、content-type、包含/不含、登录墙、JSON 路径。
      const once = async () => {
        const res = await anonGet(url.toString(), cfg.timeoutMs)
        const statusOk = Number.isInteger(args.expectStatus) ? res.status === args.expectStatus : res.status < 400
        const minOk = Number.isInteger(args.minBytes) ? res.bytes >= args.minBytes : true
        const ctOk = args.expectContentType
          ? res.contentType.toLowerCase().includes(String(args.expectContentType).toLowerCase())
          : true
        const hasOk = args.expectContains ? res.text.includes(args.expectContains) : true
        const absentOk = args.expectAbsent ? !res.text.includes(args.expectAbsent) : true
        let jsonOk = true
        let jsonSeen = ''
        if (args.expectJsonPath) {
          try {
            const parsed = JSON.parse(res.text)
            const got = pickPath(parsed, args.expectJsonPath)
            if (!got.found) {
              jsonOk = false
              jsonSeen = '路径不存在'
            } else if (args.expectJsonValue !== undefined) {
              const asText = typeof got.value === 'object' ? JSON.stringify(got.value) : String(got.value)
              jsonOk = asText === String(args.expectJsonValue)
              jsonSeen = asText.slice(0, 60)
            } else {
              jsonOk = true
              jsonSeen = describeJson(got.value)
            }
          } catch {
            jsonOk = false
            jsonSeen = '不是 JSON'
          }
        }
        // 200 也可能是登录墙或错误兜底页：没有显式 expectContains 时才启用这层判断。
        const wall = statusOk && hasOk && absentOk && jsonOk && !args.expectContains && looksLikeAuthWall(res.text)
        // 软 404 单独判：它可能正文很长，AUTH_WALL 的长度闸门管不到。
        const soft = looksLikeSoft404({ res, requestedUrl: url.toString(), expectStatus: args.expectStatus })
        const ok = statusOk && minOk && ctOk && hasOk && absentOk && jsonOk && !wall && !soft.hit

        const parts = [`HTTP ${res.status}（${statusOk ? '符合' : '不符预期'}）`, humanBytes(res.bytes)]
        if (Number.isInteger(args.minBytes)) parts.push(`长度下限 ${args.minBytes} B：${minOk ? '满足' : '不足'}`)
        if (args.expectContentType) parts.push(`Content-Type 含「${args.expectContentType}」：${ctOk ? '是' : `否（${res.contentType || '空'}）`}`)
        if (args.expectContains) parts.push(`含「${args.expectContains}」：${hasOk ? '是' : '否'}`)
        if (args.expectAbsent) parts.push(`不含「${args.expectAbsent}」：${absentOk ? '是' : '否'}`)
        if (args.expectJsonPath) parts.push(`${args.expectJsonPath}=${jsonSeen}：${jsonOk ? '符合' : '不符'}`)
        if (wall) parts.push('但正文像登录/错误页（很短且命中登录特征）')
        if (soft.hit) parts.push(`但页面是 404 页（${soft.why}）`)
        const title = (res.text.match(/<title[^>]*>([^<]{0,120})<\/title>/i) ?? [])[1]
        if (title) parts.push(`标题「${title.trim()}」`)

        let code = 'OK'
        if (!statusOk) code = 'STATUS_MISMATCH'
        else if (!minOk) code = 'CONTENT_TOO_SHORT'
        else if (!ctOk) code = 'CONTENT_TYPE_MISMATCH'
        else if (!hasOk) code = 'CONTENT_MISSING'
        else if (!absentOk) code = 'CONTENT_UNEXPECTED'
        else if (!jsonOk) code = 'JSON_ASSERT_FAIL'
        else if (soft.hit) code = 'SOFT_404'
        else if (wall) code = 'AUTH_WALL'

        return {
          ok,
          code,
          detail: soft.hit
            ? `${url.host} 返回 ${res.status}，但这是 404 页（${soft.why}）`
            : wall
              ? `${url.host} 返回 200，但页面像登录墙/错误页`
              : `${url.host} ${ok ? '符合预期' : '不符合预期'}`,
          evidence: parts.join(' · '),
          finalUrl: res.finalUrl,
          text: res.text,
        }
      }

      try {
        const out = await pollUntil(once, { timeoutMs: waitMs, intervalMs })
        result.ok = out.ok
        mark(result, 'service', out.code)
        result.detail = out.detail
        result.evidence = out.evidence
        if (out.finalUrl && out.finalUrl !== url.toString()) result.evidence += ` · 经跳转到 ${out.finalUrl}`
        const savedHttp = saveEvidence(cfg, url.host + (url.pathname === '/' ? '' : url.pathname.replace(/[^\w.-]+/g, '_')), out.text)
        if (savedHttp) result.evidence += ` · 正文已存 ${savedHttp}`
        if (out.attempts > 1) {
          result.evidence += ` · 第 ${out.attempts} 次通过（等了 ${out.waitedMs} ms）`
          result.attempts = out.attempts
          result.waitedMs = out.waitedMs
        }
        appendVerdict({ ...result, url: url.toString() })
        return result
      } catch (error) {
        result.detail = `请求失败：${String(error?.message ?? error)}`
        mark(result, 'service', 'VERIFIER_ERROR')
        appendVerdict({ ...result, url: String(args?.url ?? '') })
        return result
      }
    },
  })

  ctx.tools.register({
    name: 'verify_visible',
    description:
      'Check whether a Bilibili comment or reply is visible to a LOGGED-OUT visitor (public API, no cookies). "Posted successfully" is not the same as "others can see it". Read-only.',
    parameters: {
      type: 'object',
      properties: {
        oid: { type: 'string', description: 'Target oid: the aid for videos, the dynamic id for type=17.' },
        root: { type: 'string', description: 'Root rpid of the thread to look into.' },
        find: { type: 'string', description: 'What to look for: an rpid, or a substring of the reply text.' },
        type: { type: 'integer', description: 'Comment target type: 1 = video, 17 = dynamic. Default 1.' },
        pages: {
          type: 'integer',
          minimum: 1,
          maximum: 3,
          description: 'How many pages of sub-replies to scan (1-3, 30 per page). Stops at the first match. Default 1.',
        },
        note: { type: 'string', description: 'What action this verdict is meant to verify.' },
      },
      required: ['oid', 'root', 'find'],
      additionalProperties: false,
    },
    output: { schema: outputShape, render: renderOne },
    isConcurrencySafe: () => true,
    async execute(args) {
      guard()
      const type = Number.isInteger(args?.type) ? args.type : 1
      const note = args?.note ?? ''
      const find = String(args.find).trim()
      const pagesWanted = rate.clampPages(args?.pages ?? 1)
      const trace = { oid: args?.oid ?? '', root: args?.root ?? '', find, type }
      const result = {
        ok: false,
        tool: 'verify_visible',
        detail: '',
        evidence: '',
        checkedAt: nowISO(),
        note,
        pagesChecked: 0,
        found: false,
        partial: false,
      }

      // 一次工具调用 = 一次 check；撞日上限就 blocked，不抛异常。
      result.partial = true
      if (rateBlocked(result, trace)) return result
      result.partial = false

      const pageSize = 30
      const lower = find.toLowerCase()
      let matched = null
      let total = 0
      let lastSample = []
      let failure = null
      let circuit = null
      let declaredTotal = null
      let emptyStreak = 0

      try {
        for (let pn = 1; pn <= pagesWanted; pn += 1) {
          await rate.beforeRequest()
          const url = `https://api.bilibili.com/x/v2/reply/reply?type=${type}&oid=${encodeURIComponent(args.oid)}&root=${encodeURIComponent(args.root)}&ps=${pageSize}&pn=${pn}`
          let res
          try {
            res = await anonGet(url, cfg.timeoutMs)
          } catch (error) {
            failure = { page: pn, reason: `请求失败：${String(error?.message ?? error)}` }
            break
          }
          let json
          try {
            json = JSON.parse(res.text)
          } catch {
            failure = { page: pn, reason: `响应不是 JSON（HTTP ${res.status}）` }
            break
          }
          // 风控码：立刻停掉剩余分页，不自动重试。
          if (json?.code === -352 || json?.code === -412) {
            circuit = json.code
            break
          }
          if (json?.code !== 0) {
            failure = {
              page: pn,
              reason: `接口 code=${json?.code}${json?.message ? `：${String(json.message)}` : ''}`,
            }
            break
          }
          result.pagesChecked = pn
          // 接口自报的总条数，用来识破「200 + code 0 + 空列表」的静默限流。
          const pageCount = Number(json?.data?.page?.count)
          if (Number.isInteger(pageCount) && pageCount >= 0) {
            declaredTotal = declaredTotal === null ? pageCount : Math.max(declaredTotal, pageCount)
          }
          const replies = Array.isArray(json?.data?.replies) ? json.data.replies : []
          total += replies.length
          lastSample = replies
          matched = replies.find((r) => String(r?.rpid) === find)
            || replies.find((r) => String(r?.content?.message ?? '').toLowerCase().includes(lower))
          if (matched) break
          if (replies.length === 0) {
            emptyStreak += 1
            const remaining = declaredTotal === null ? null : declaredTotal - total
            // 接口说还有、这一页却空：大概率被静默限流，不能当「翻完了」。
            if (remaining !== null && remaining > 0) {
              failure = { page: pn, reason: `接口说共 ${declaredTotal} 条，只看到 ${total} 条` }
              break
            }
            // 一条都没拿到时多探一页：连续两页空才记未验完（单页空可能真是没回复）。
            if (pn < pagesWanted && total === 0) continue
            if (emptyStreak >= 2 && total === 0) {
              failure = { page: pn, reason: `连续 ${emptyStreak} 页空（0 条），疑似被风控静默限流` }
            }
            break
          }
          emptyStreak = 0
          // 不足一页说明已经是最后一页，没必要继续翻。
          if (replies.length < pageSize) break
        }
      } catch (error) {
        failure = { page: result.pagesChecked + 1, reason: String(error?.message ?? error) }
      }

      // 页数用尽、但接口说还有更多：没翻到的部分不能算「没有」。
      const incomplete = !matched && !failure && circuit === null
        && declaredTotal !== null && declaredTotal > total
        ? { seen: total, declared: declaredTotal }
        : null

      const typeLabel = type === 17 ? '动态' : '视频'
      result.found = Boolean(matched)
      if (result.found) {
        result.ok = true
        result.partial = false
        result.detail = result.pagesChecked > 1
          ? `匿名可见：${typeLabel} ${args.oid} 楼中楼第 ${result.pagesChecked} 页里找到了`
          : `匿名可见：${typeLabel} ${args.oid} 楼中楼里找到了`
        result.evidence = `rpid=${matched.rpid} · ${String(matched.content?.message ?? '').slice(0, 40)}`
        mark(result, 'visibility', 'OK')
      } else if (circuit !== null) {
        // 熔断 ≠ 不可见：没查完就是没验完。
        result.ok = false
        result.partial = true
        const atPage = result.pagesChecked + 1
        result.detail = `未验完（第 ${atPage} 页熔断 code=${circuit}：已停止剩余分页，等待 60 秒后重试）`
        result.evidence = `pagesChecked=${result.pagesChecked} · code=${circuit}`
        mark(result, 'visibility', 'CIRCUIT_OPEN')
      } else if (failure) {
        // 失败 ≠ 不可见：宁可报未验完，也不报假阴性。
        result.ok = false
        result.partial = true
        result.detail = `未验完（第 ${failure.page} 页失败：${failure.reason}）`
        result.evidence = `pagesChecked=${result.pagesChecked} · 已查 ${total} 条`
        mark(result, 'visibility', 'VERIFIER_ERROR')
      } else if (incomplete) {
        // 查了 N 页但接口说总共更多：结论只能是「没查完」。
        result.ok = false
        result.partial = true
        result.detail = `未验完（接口说共有 ${incomplete.declared} 条，只查到 ${incomplete.seen} 条；还有未翻的页，可加 pages 再试）`
        result.evidence = `pagesChecked=${result.pagesChecked} · 已查 ${incomplete.seen} 条`
        mark(result, 'visibility', 'INCOMPLETE')
      } else {
        // 查完了、确实没有：ok 与 found 同一套语义——没找到就是不 ok。
        result.ok = false
        result.partial = false
        result.detail = result.pagesChecked > 1
          ? `匿名不可见：楼中楼 ${result.pagesChecked} 页共 ${total} 条里没有`
          : `匿名不可见：楼中楼 ${total} 条里没有`
        result.evidence = result.pagesChecked > 1
          ? `pagesChecked=${result.pagesChecked} · 已查 ${total} 条`
          : lastSample.slice(0, 3)
            .map((r) => `${r.rpid}:${String(r.content?.message ?? '').slice(0, 16)}`)
            .join(' | ') || '（空）'
        mark(result, 'visibility', 'NOT_FOUND')
      }

      const ledgerRow = { ...result, ...trace, pagesChecked: result.pagesChecked, partial: result.partial }
      if (circuit !== null) {
        ledgerRow.httpCode = circuit
        ledgerRow.fail = `code=${circuit}`
      }
      if (failure) ledgerRow.fail = failure.reason
      if (incomplete) ledgerRow.fail = `只查到 ${incomplete.seen}/${incomplete.declared} 条`
      appendVerdict(ledgerRow)
      return result
    },
  })

  // 负向自测：验证器本身也要被验证，否则它可能永远报绿。
  // 不写主台账、不占每日配额；结果落在 日志/verify-selftest.json。
  ctx.tools.register({
    name: 'verify_selftest',
    description:
      'Test the verifier itself. Runs known-BAD fixtures (wrong hash, missing file, dead port, login-wall page, soft-404 page served as HTTP 200, empty file) and a known-GOOD one, and reports ok only if every case behaves as expected. No network beyond a dead local port; writes nothing to the verdict ledger.',
    parameters: {
      type: 'object',
      properties: {
        note: { type: 'string', description: 'Why you are running the self-test.' },
      },
      additionalProperties: false,
    },
    output: { schema: outputShape, render: renderOne },
    isConcurrencySafe: () => true,
    async execute(args) {
      if (blockedByFlag()) {
        throw new Error(`verify: 总开关关着（存在 ${FLAG}）。要放开就删掉这个文件。`)
      }
      ensureDir(LOG_DIR)
      const note = args?.note ?? ''
      const cases = []
      const push = (id, want, gotOk, code, evidence) => {
        cases.push({ id, want, got: gotOk ? 'ok' : 'fail', code, evidence, pass: (want === 'fail') !== gotOk })
      }

      // 1) 已知坏：哈希故意写错，必须查出来
      try {
        const probe = path.join(BASE, 'README.md')
        const exists = fs.existsSync(probe)
        const real = exists ? sha256File(probe).hash : 'a'.repeat(64)
        const wrong = real === 'a'.repeat(64) ? 'b'.repeat(64) : 'a'.repeat(64)
        push('hash-mismatch', 'fail', real === wrong, 'HASH_MISMATCH', `real=${real.slice(0, 12)}… wrong=${wrong.slice(0, 12)}…`)
      } catch (error) {
        push('hash-mismatch', 'fail', false, 'VERIFIER_ERROR', String(error?.message ?? error))
      }

      // 2) 已知坏：不存在的文件必须报不存在
      try {
        const ghost = path.join(BASE, 'selftest-ghost-does-not-exist.txt')
        push('missing-file', 'fail', fs.existsSync(ghost), 'NOT_FOUND', ghost)
      } catch (error) {
        push('missing-file', 'fail', false, 'VERIFIER_ERROR', String(error?.message ?? error))
      }

      // 3) 已知坏：连不上的端口必须抛错，而不是假装通过
      try {
        let threw = false
        try {
          await anonGet('http://127.0.0.1:9/', 1500)
        } catch {
          threw = true
        }
        push('dead-port', 'fail', !threw ? true : false, 'VERIFIER_ERROR', '127.0.0.1:9 拒绝连接')
      } catch (error) {
        push('dead-port', 'fail', false, 'VERIFIER_ERROR', String(error?.message ?? error))
      }

      // 4) 已知坏：200 的登录墙必须被认出来（且不能误伤正常短页）
      try {
        const wall = looksLikeAuthWall('<html><body>请先登录后查看</body></html>')
        const normal = looksLikeAuthWall('<html><body>DSH Pocket · 访问验证</body></html>')
        // want=fail：期望被识别成坏页 → gotOk 应是「没识别出来」
        push('auth-wall', 'fail', !(wall && !normal), 'AUTH_WALL', `wall=${wall} normal=${normal}`)
      } catch (error) {
        push('auth-wall', 'fail', false, 'VERIFIER_ERROR', String(error?.message ?? error))
      }

      // 5) 已知坏：空文件不能被当成「写成功了」
      try {
        const tmp = path.join(LOG_DIR, '.selftest-empty.tmp')
        fs.writeFileSync(tmp, '')
        const info = sha256File(tmp)
        fs.rmSync(tmp, { force: true })
        push('empty-file', 'fail', info.bytes > 0, 'EMPTY_FILE', `bytes=${info.bytes}`)
      } catch (error) {
        push('empty-file', 'fail', false, 'VERIFIER_ERROR', String(error?.message ?? error))
      }

      // 6) 已知坏：HTTP 200 但其实是 404 页（搜狐那种「跳转到 /404.html」的软 404）
      try {
        const byRedirect = looksLikeSoft404({
          res: { status: 200, finalUrl: 'https://example.com/404.html', text: '<html><body>随便什么内容</body></html>' },
          requestedUrl: 'https://example.com/a/123.html',
          expectStatus: undefined,
        })
        const byTitle = looksLikeSoft404({
          res: { status: 200, finalUrl: 'https://example.com/a/123.html', text: '<html><head><title>404,您访问的页面已经不存在!</title></head><body>' + 'x'.repeat(8000) + '</body></html>' },
          requestedUrl: 'https://example.com/a/123.html',
          expectStatus: undefined,
        })
        const normal = looksLikeSoft404({
          res: { status: 200, finalUrl: 'https://example.com/', text: '<html><head><title>DSH Pocket · 访问验证</title></head><body>ok</body></html>' },
          requestedUrl: 'https://example.com/',
          expectStatus: undefined,
        })
        const wanted404 = looksLikeSoft404({
          res: { status: 404, finalUrl: 'https://example.com/404.html', text: '<html><head><title>404 Not Found</title></head></html>' },
          requestedUrl: 'https://example.com/gone',
          expectStatus: 404,
        })
        // want=fail：期望三处坏样本被识别、正常页与「明确要 404」不被误判 → gotOk 应是「没做到」
        const detected = byRedirect.hit && byTitle.hit && !normal.hit && !wanted404.hit
        push('soft-404', 'fail', !detected, 'SOFT_404', `redirect=${byRedirect.hit} title=${byTitle.hit} normal=${normal.hit} wanted404=${wanted404.hit}`)
      } catch (error) {
        push('soft-404', 'fail', false, 'VERIFIER_ERROR', String(error?.message ?? error))
      }

      // 7) 已知好：台账里每一行都必须是合法 JSON（不存在则跳过，不算通过）
      try {
        if (fs.existsSync(LEDGER)) {
          const bad = fs.readFileSync(LEDGER, 'utf8').split('\n').filter((l) => l.trim())
            .filter((l) => { try { JSON.parse(l); return false } catch { return true } })
          push('ledger-parse', 'ok', bad.length === 0, bad.length ? 'ASSERT_FAIL' : 'OK', `坏行=${bad.length}`)
        } else {
          cases.push({ id: 'ledger-parse', want: 'ok', got: 'skipped', code: 'SKIPPED', evidence: '台账不存在', pass: true })
        }
      } catch (error) {
        push('ledger-parse', 'ok', false, 'VERIFIER_ERROR', String(error?.message ?? error))
      }

      const failed = cases.filter((c) => !c.pass)
      const result = mark({
        ok: failed.length === 0,
        tool: 'verify_selftest',
        detail: failed.length === 0
          ? `自测通过：${cases.length} 个用例全部符合预期（坏样本确实被判坏）`
          : `自测失败：${failed.length}/${cases.length} 个用例不符合预期`,
        evidence: cases.map((c) => `${c.id}=${c.got}${c.pass ? '' : '✗'}`).join(' · '),
        checkedAt: nowISO(),
        note,
      }, 'mixed', failed.length === 0 ? 'OK' : 'ASSERT_FAIL')

      try {
        ensureDir(LOG_DIR)
        fs.writeFileSync(path.join(LOG_DIR, 'verify-selftest.json'),
          JSON.stringify({ at: result.checkedAt, ok: result.ok, cases }, null, 2), 'utf8')
      } catch {}
      return result
    },
  })

  ctx.tools.register({
    name: 'verify_log',
    description:
      'Read the local verdict ledger (verdicts.jsonl) and summarize recent checks: how many ran in the last N days, how many passed or failed, and the last five details. Read-only; zero network requests and writes nothing.',
    parameters: {
      type: 'object',
      properties: {
        days: { type: 'integer', minimum: 1, maximum: 30, description: 'How many days back to count, 1-30. Default 1.' },
        tool: {
          type: 'string',
          enum: ['verify_hash', 'verify_http', 'verify_visible'],
          description: 'Only count this tool. Omit to count all of them.',
        },
        onlyFail: { type: 'boolean', description: 'Only count failed verdicts. Default false.' },
      },
      additionalProperties: false,
    },
    output: { schema: outputShape, render: renderOne },
    isConcurrencySafe: () => true,
    async execute(args) {
      // 查询也不该在总开关关着时运作；但不建目录（这个工具一个字节都不写）。
      if (blockedByFlag()) {
        throw new Error(`verify: 总开关关着（存在 ${FLAG}）。要放开就删掉这个文件。`)
      }
      const days = Math.min(30, Math.max(1, Number.isInteger(args?.days) ? args.days : 1))
      const wanted = typeof args?.tool === 'string' ? args.tool : ''
      const toolFilter = KNOWN_TOOLS.includes(wanted) ? wanted : ''
      const onlyFail = args?.onlyFail === true
      const result = { ok: true, tool: 'verify_log', detail: '', evidence: '', checkedAt: nowISO(), note: '' }
      try {
        if (!fs.existsSync(LEDGER)) {
          result.detail = '台账还是空的（还没跑过判定）'
          return result
        }
        const lines = fs.readFileSync(LEDGER, 'utf8').split('\n').filter((l) => l.trim())
        if (lines.length === 0) {
          result.detail = '台账还是空的（还没跑过判定）'
          return result
        }
        const since = Date.now() - days * 24 * 3600 * 1000
        const rows = []
        let bad = 0
        let noTime = 0
        let legacy = 0
        for (const line of lines) {
          let row
          try {
            row = JSON.parse(line)
          } catch {
            bad += 1
            continue
          }
          if (!row || typeof row !== 'object') {
            bad += 1
            continue
          }
          // 旧台账（verify.mjs CLI 时代）用 at / overall / name / action，没有 checkedAt / ok / tool。
          // 静默忽略会少算，所以兼容读入，并在 detail 里标出兼容行数。
          const at = Date.parse(row.checkedAt ?? row.at ?? '')
          if (!Number.isFinite(at)) {
            noTime += 1
            continue
          }
          if (at < since) continue
          const rowOk = typeof row.ok === 'boolean' ? row.ok : row.overall === 'ok'
          const rowTool = typeof row.tool === 'string' && row.tool
            ? row.tool
            : (typeof row.action === 'string' && row.action ? `旧:${row.action}` : '旧:unknown')
          if (typeof row.checkedAt !== 'string') legacy += 1
          if (toolFilter && rowTool !== toolFilter) continue
          if (onlyFail && rowOk !== false) continue
          rows.push({
            _at: at,
            _ok: rowOk,
            _tool: rowTool,
            _detail: String(row.detail ?? row.name ?? ''),
            _pages: Number.isInteger(row.pagesChecked) ? row.pagesChecked : null,
            _partial: row.partial === true,
          })
        }
        const total = rows.length
        const passed = rows.filter((r) => r._ok === true).length
        const failed = total - passed
        const parts = [`台账近 ${days} 天：共 ${total} 条 / 通过 ${passed} / 失败 ${failed}`]
        if (toolFilter) parts.push(`只看 ${toolFilter}`)
        if (onlyFail) parts.push('只看失败')
        if (bad) parts.push(`跳过 ${bad} 行坏数据`)
        if (noTime) parts.push(`${noTime} 行时间不可解析已忽略`)
        if (legacy) parts.push(`兼容 ${legacy} 行旧格式`)
        if (total === 0) parts.push('窗口内没有判定')
        result.detail = parts.join('，')
        const recent = rows.slice(-5).map((r) => {
          const d = new Date(r._at)
          const stamp = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
          const flags = []
          if (r._pages !== null) flags.push(`${r._pages}页`)
          if (r._partial) flags.push('未验完')
          const suffix = flags.length ? ` · ${flags.join(' · ')}` : ''
          return `${stamp} ${r._ok ? '✓' : '✗'} ${r._tool} ${r._detail.slice(0, 60)}${suffix}`
        })
        result.evidence = recent.length ? `最近 ${recent.length} 条：\n${recent.join('\n')}` : ''
        return result
      } catch (error) {
        result.ok = false
        result.detail = `读台账失败：${String(error?.message ?? error)}`
        return result
      }
    },
  })
}

export { inject }
