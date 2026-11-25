// rate.mjs — 匿名请求的速率护栏。
//
// 为什么要有它：这三个工具是匿名直连，绕开了 dsh-bili-whale 的 guardedFetch 预算闸。
// 2026-11-23 凌晨直连 api.bilibili.com 被 -412 关过 5 分钟。护栏做在插件里最省心：
//   - 每天 check 次数有软上限（一次工具调用 = 一次 check，翻几页都算一次）
//   - 相邻两次 HTTP 请求之间留 minGap + 抖动，不够就等够再发（不要拒）
//   - 计数落盘，重启不清零；跨天自动归零；原子写（tmp + rename）
//
// 所有时钟 / 随机数 / sleep 都可注入，离线测试用假计时器断言等待被调用。
import fs from 'node:fs'
import path from 'node:path'

export const RATE_DEFAULTS = Object.freeze({
  maxChecksPerDay: 20,
  maxPagesPerCheck: 3,
  minGapMs: 2000,
  jitterMinMs: 300,
  jitterMaxMs: 800,
  maxWaitMs: 2500,
})

// pages 的硬上限：施工单写死 1–3，config 只能往下压，不能往上放。
export const MAX_PAGES_HARD = 3

const pad2 = (n) => String(n).padStart(2, '0')

function toInt(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.trunc(n) : fallback
}

// 本地日（跨天按本地零点归零；lastAt 仍写 UTC ISO）。
export function dayKey(when) {
  const d = when instanceof Date ? when : new Date(when ?? Date.now())
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

export function freshState(day) {
  return { day, checks: 0, requests: 0, lastAt: null }
}

export function normalizeState(raw, day) {
  if (!raw || typeof raw !== 'object' || raw.day !== day) return freshState(day)
  return {
    day,
    checks: Math.max(0, toInt(raw.checks, 0)),
    requests: Math.max(0, toInt(raw.requests, 0)),
    lastAt: typeof raw.lastAt === 'string' && Number.isFinite(Date.parse(raw.lastAt)) ? raw.lastAt : null,
  }
}

function readConfig(source = {}) {
  const cfg = { ...RATE_DEFAULTS }
  if (Number.isFinite(Number(source.maxChecksPerDay))) {
    cfg.maxChecksPerDay = Math.max(0, Math.trunc(Number(source.maxChecksPerDay)))
  }
  if (Number.isFinite(Number(source.minGapMs))) {
    cfg.minGapMs = Math.max(0, Math.trunc(Number(source.minGapMs)))
  }
  if (Number.isFinite(Number(source.maxPagesPerCheck))) {
    cfg.maxPagesPerCheck = Math.max(1, Math.trunc(Number(source.maxPagesPerCheck)))
  }
  if (Array.isArray(source.jitterMs) && source.jitterMs.length === 2) {
    const lo = Math.max(0, toInt(source.jitterMs[0], cfg.jitterMinMs))
    const hi = Math.max(lo, toInt(source.jitterMs[1], cfg.jitterMaxMs))
    cfg.jitterMinMs = lo
    cfg.jitterMaxMs = hi
  }
  return cfg
}

export function createRateGuard(options = {}) {
  const file = options.file
  if (!file) throw new Error('createRateGuard: 需要 file')

  const cfg = readConfig(options.config)
  const now = typeof options.now === 'function' ? options.now : () => new Date()
  const rand = typeof options.rand === 'function' ? options.rand : Math.random
  const sleep = typeof options.sleep === 'function'
    ? options.sleep
    : (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const log = typeof options.log === 'function' ? options.log : (msg) => console.warn(msg)

  function readState() {
    const day = dayKey(now())
    try {
      return normalizeState(JSON.parse(fs.readFileSync(file, 'utf8')), day)
    } catch {
      return freshState(day)
    }
  }

  // 原子写：先写 <file>.tmp 再 rename。写失败只记一条日志，绝不让主流程崩。
  function writeState(state) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = `${file}.tmp`
      fs.writeFileSync(tmp, `${JSON.stringify(state)}\n`, 'utf8')
      fs.renameSync(tmp, file)
      return true
    } catch (error) {
      try { log(`verify-rate 写入失败：${String(error?.message ?? error)}`) } catch {}
      return false
    }
  }

  function randomJitter() {
    const span = cfg.jitterMaxMs - cfg.jitterMinMs
    return cfg.jitterMinMs + Math.floor(rand() * (span + 1))
  }

  // 一次工具调用 = 一次 check。撞到日上限返回 blocked，不抛异常。
  function beginCheck() {
    const state = readState()
    if (state.checks >= cfg.maxChecksPerDay) {
      return {
        allowed: false,
        blocked: true,
        used: state.checks,
        max: cfg.maxChecksPerDay,
        detail: `今天已验 ${cfg.maxChecksPerDay} 次（软上限），明天再验；这条先记『未验完』`,
      }
    }
    state.checks += 1
    writeState(state)
    return { allowed: true, blocked: false, used: state.checks, max: cfg.maxChecksPerDay, detail: '' }
  }

  // pages 参数收敛：1 ≤ pages ≤ min(3, config.maxPagesPerCheck)。
  function clampPages(requested) {
    const want = toInt(requested, 1)
    const cap = Math.min(MAX_PAGES_HARD, cfg.maxPagesPerCheck)
    return Math.min(cap, Math.max(1, want))
  }

  let chain = Promise.resolve()

  // 发请求前的闸：串行化（避免并发时都读到同一个 lastAt），间隔不够就等。
  // 单次等待上限 maxWaitMs（2500ms），等不完也照发 —— 施工单要求「不要拒」。
  function beforeRequest() {
    const run = chain.then(async () => {
      try {
        const state = readState()
        const gap = cfg.minGapMs + randomJitter()
        if (state.lastAt) {
          const elapsed = now().getTime() - Date.parse(state.lastAt)
          const deficit = gap - elapsed
          if (deficit > 0) await sleep(Math.min(deficit, cfg.maxWaitMs))
        }
        state.requests += 1
        state.lastAt = now().toISOString()
        writeState(state)
        return { requests: state.requests, gap }
      } catch (error) {
        try { log(`verify-rate 等待/记账失败：${String(error?.message ?? error)}`) } catch {}
        return { requests: 0, gap: 0, degraded: true }
      }
    })
    chain = run.then(() => {}, () => {})
    return run
  }

  return {
    file,
    config: { ...cfg },
    beginCheck,
    clampPages,
    beforeRequest,
    // 读当前落盘状态（会按今天归一化，但不会把跨天归零写回）。
    snapshot: readState,
  }
}
