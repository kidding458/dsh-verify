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

const pad2 = (n) => String(n).padStart(2, '0')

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
    return { status: res.status, bytes: Buffer.byteLength(text, 'utf8'), text }
  } finally {
    clearTimeout(timer)
  }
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
    pagesChecked: { type: 'integer' },
    found: { type: 'boolean' },
    partial: { type: 'boolean' },
  },
  required: ['ok', 'tool', 'detail'],
}

function renderOne(_args, v) {
  return [{
    type: 'text',
    text: [verdictLine(v), v.evidence ? `证据：${v.evidence}` : '', v.note ? `注意：${v.note}` : '']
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
      const result = { ok: false, tool: 'verify_hash', detail: '', evidence: '', checkedAt: nowISO(), note }
      try {
        if (!fs.existsSync(args.path)) {
          result.detail = `文件不存在：${args.path}`
          result.evidence = 'exists=false'
          appendVerdict({ ...result, path: args.path })
          return result
        }
        const a = sha256File(args.path)
        if (args.compareTo) {
          if (!fs.existsSync(args.compareTo)) {
            result.detail = `对照文件不存在：${args.compareTo}`
            result.evidence = 'compareTo=missing'
            appendVerdict({ ...result, path: args.path, compareTo: args.compareTo })
            return result
          }
          const b = sha256File(args.compareTo)
          result.ok = a.hash === b.hash
          result.detail = result.ok
            ? `两份一致：${path.basename(args.path)}`
            : `两份不同：${path.basename(args.path)}`
          result.evidence = result.ok
            ? `${a.hash.slice(0, 12)}…`
            : `A=${a.hash.slice(0, 12)}… B=${b.hash.slice(0, 12)}…`
          appendVerdict({ ...result, path: args.path, compareTo: args.compareTo })
          return result
        }
        if (args.expect) {
          const want = String(args.expect).trim().toLowerCase()
          result.ok = a.hash === want
          result.detail = result.ok ? `哈希一致：${path.basename(args.path)}` : `哈希不一致：${path.basename(args.path)}`
          result.evidence = `实际 ${a.hash.slice(0, 16)}… 期望 ${want.slice(0, 16)}…`
          appendVerdict({ ...result, path: args.path })
          return result
        }
        result.ok = a.bytes > 0
        result.detail = result.ok ? `文件在且非空：${path.basename(args.path)}` : `文件在但是空的：${path.basename(args.path)}`
        result.evidence = `${humanBytes(a.bytes)} sha256=${a.hash.slice(0, 16)}…`
        result.note = [note, '只查了存在与大小，没断言内容'].filter(Boolean).join(' · ')
        appendVerdict({ ...result, path: args.path })
        return result
      } catch (error) {
        result.detail = `检查失败：${String(error?.message ?? error)}`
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
      const result = { ok: false, tool: 'verify_http', detail: '', evidence: '', checkedAt: nowISO(), note }
      try {
        const url = new URL(String(args.url))
        if (!/^https?:$/.test(url.protocol)) throw new Error('只支持 http/https')
        // verify_http 暂不计入每日 check（先试运行）：它主要打本地/内网服务，不碰 B 站接口。
        const res = await anonGet(url.toString(), cfg.timeoutMs)
        const statusOk = Number.isInteger(args.expectStatus) ? res.status === args.expectStatus : res.status < 400
        const hasOk = args.expectContains ? res.text.includes(args.expectContains) : true
        const absentOk = args.expectAbsent ? !res.text.includes(args.expectAbsent) : true
        result.ok = statusOk && hasOk && absentOk
        const parts = []
        parts.push(`HTTP ${res.status}（${statusOk ? '符合' : '不符预期'}）`)
        parts.push(humanBytes(res.bytes))
        if (args.expectContains) parts.push(`含「${args.expectContains}」：${hasOk ? '是' : '否'}`)
        if (args.expectAbsent) parts.push(`不含「${args.expectAbsent}」：${absentOk ? '是' : '否'}`)
        result.detail = `${url.host} ${result.ok ? '符合预期' : '不符合预期'}`
        result.evidence = parts.join(' · ')
        const title = (res.text.match(/<title[^>]*>([^<]{0,120})<\/title>/i) ?? [])[1]
        if (title) result.evidence += ` · 标题「${title.trim()}」`
        appendVerdict({ ...result, url: url.toString() })
        return result
      } catch (error) {
        result.detail = `请求失败：${String(error?.message ?? error)}`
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
      } else if (circuit !== null) {
        // 熔断 ≠ 不可见：没查完就是没验完。
        result.ok = false
        result.partial = true
        const atPage = result.pagesChecked + 1
        result.detail = `未验完（第 ${atPage} 页熔断 code=${circuit}：已停止剩余分页，等待 60 秒后重试）`
        result.evidence = `pagesChecked=${result.pagesChecked} · code=${circuit}`
      } else if (failure) {
        // 失败 ≠ 不可见：宁可报未验完，也不报假阴性。
        result.ok = false
        result.partial = true
        result.detail = `未验完（第 ${failure.page} 页失败：${failure.reason}）`
        result.evidence = `pagesChecked=${result.pagesChecked} · 已查 ${total} 条`
      } else if (incomplete) {
        // 查了 N 页但接口说总共更多：结论只能是「没查完」。
        result.ok = false
        result.partial = true
        result.detail = `未验完（接口说共有 ${incomplete.declared} 条，只查到 ${incomplete.seen} 条；还有未翻的页，可加 pages 再试）`
        result.evidence = `pagesChecked=${result.pagesChecked} · 已查 ${incomplete.seen} 条`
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
      }

      const ledgerRow = { ...result, ...trace, pagesChecked: result.pagesChecked, partial: result.partial }
      if (circuit !== null) {
        ledgerRow.code = circuit
        ledgerRow.fail = `code=${circuit}`
      }
      if (failure) ledgerRow.fail = failure.reason
      if (incomplete) ledgerRow.fail = `只查到 ${incomplete.seen}/${incomplete.declared} 条`
      appendVerdict(ledgerRow)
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
