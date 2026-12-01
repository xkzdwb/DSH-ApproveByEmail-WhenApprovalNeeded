// 发完完成邮件之后的「邮件待命」：留一个半小时的窗口，等你回邮件下命令。
//
// 为什么要有它：完成邮件是单向通知，任务已经收尾了。如果你看完邮件发现还要补一句
// （「把那份报告也发一份 PDF」「第 2 节再展开点」），原本只能回到电脑前重新打字。
// 这个窗口把「回邮件」变成「继续对话」：窗口期内任何一封来自你的、不带待办令牌的邮件，
// 都会被当成一句话输入投进那个会话，于是任务继续跑。
//
// 边界（都是刻意选的）：
//   · 只对顶层会话开窗口，子会话 / 分叉不参与（和完成邮件一致，避免一次任务开出好几个窗口）。
//   · 带待办令牌的邮件不在这里处理 —— 它是审批/提问的答复，交给 answerer，免得同一封信被吃两次。
//   · 窗口只延长、不新建：命令触发的那个 turn 收尾时又会发一封完成邮件，窗口顺延半小时。
//   · 投递失败只记日志与审计，不重试；命令本身来自邮件，用户随时可以再发一次。
import { appendAudit } from './audit.mjs'
import { screenCommandHeaders, looksLikeReply } from './decision.mjs'
import { parseHeaders, parseMessage, extractNewText } from './mime.mjs'
import { extractTokens, newToken } from './token.mjs'

/** 一封邮件最多当多长的命令投进去（防止有人把整篇文档当命令发）。 */
const MAX_COMMAND_CHARS = 4000

/** 子会话 / 分叉不参与待命，理由与完成邮件相同。 */
function skipReason(session) {
  if (session === undefined || session === null) return '没有会话'
  const header = session.header
  if (header === undefined || header === null) return '没有会话头'
  if (header.origin === 'subagent') return '子会话'
  if (header.parentSession !== undefined && header.parentSession !== null) return '子会话'
  return null
}

/**
 * 造一个「邮件待命」监视器：完成邮件发出去之后开窗口，窗口内收到的命令邮件投回会话。
 * @param options.settings - readSettings() 的产物。
 * @param options.deps - { createWatcher, deliverPrompt, pendingTokens, log, auditFile, now }
 * @returns { open(session, info), close(sessionId), windows(), stop() }
 */
export function createMailCommander({ settings, deps }) {
  const {
    createWatcher,
    deliverPrompt,
    pendingTokens = () => [],
    log = () => {},
    auditFile,
    now = () => new Date(),
  } = deps

  /** sessionId → { sessionId, title, openedAt, deadline, timer } */
  const windows = new Map()
  let watcher = null
  let timer = null
  let polling = false
  let closeRequested = false
  let lastPollError = null
  let stopped = false

  const waitMinutes = Math.max(0, Math.round(Number(settings.idleAfterMailMs ?? 0) / 60000))

  function audit(record) {
    void appendAudit(auditFile, { kind: 'mail-command', ...record }, log)
  }

  // ---- 收件箱轮询 ----

  function schedule(delay) {
    if (timer !== null) return
    timer = setTimeout(() => {
      timer = null
      void tick()
    }, Math.max(0, delay))
    timer.unref?.()
  }

  function ensureWatcher() {
    if (watcher === null) {
      watcher = createWatcher({
        ...settings.imap,
        user: settings.user,
        authCode: settings.authCode,
        log,
      })
    }
    if (timer === null && !polling) schedule(0)
  }

  function stopWatcher() {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (polling) {
      closeRequested = true
      return
    }
    const current = watcher
    watcher = null
    if (current !== null) void current.close().catch((error) => log(`关闭待命收信连接失败（忽略）：${error?.message ?? error}`))
  }

  /**
   * 挑出这封命令该投给哪个会话。
   * 顺序：正文/主题里点名的会话 id → 点名的会话名 → 只有一个在待命 → 放弃。
   *
   * ⚠ 最后一档是**放弃**，不是「挑最近开窗的那个」。
   * 以前那一档是「无人可归就给你最近收尾的会话」，在只开一个窗口时无害，
   * 但它以「一定会投出去」为前提；一旦同时有多个窗口，它就会把一封本该去 A 的命令
   * 塞进 B —— 而 B 会真的开始执行。邮件是异步通道，猜错会话的代价是让一个不相干的
   * 会话按别人（或另一封信）的指令动手，所以这里宁可丢掉，也不猜。
   * @param subject - 主题。
   * @param text - 你新写的正文。
   * @returns { entry, reason } 或 null（null = 无法确定归属，丢弃）。
   */
  function pickSession(subject, text) {
    if (windows.size === 0) return null
    const haystack = `${subject}\n${text}`
    for (const entry of windows.values()) {
      if (haystack.includes(entry.sessionId)) return { entry, reason: '正文里写了会话 id' }
    }
    for (const entry of windows.values()) {
      if (entry.title !== '' && haystack.includes(entry.title)) return { entry, reason: '正文里写了会话名' }
    }
    if (windows.size === 1) {
      for (const entry of windows.values()) return { entry, reason: '只有一个会话在待命' }
    }
    return null
  }

  /** 投递一条命令；失败只记账，不回滚窗口（用户随时可以再发一封）。 */
  async function deliver(entry, text, message, reason) {
    const clipped = text.length > MAX_COMMAND_CHARS
      ? `${text.slice(0, MAX_COMMAND_CHARS)}\n…（邮件过长，已截断到 ${MAX_COMMAND_CHARS} 字）`
      : text
    const prompt = `${settings.afterMailPromptPrefix} ${clipped}`.trim()
    try {
      await deliverPrompt(entry.sessionId, prompt)
      log(`按邮件指令继续 ${entry.sessionId}（${reason}，${clipped.length} 字）`)
      audit({ event: 'delivered', session: entry.sessionId, uid: message.uid, chars: clipped.length, reason })
    } catch (error) {
      const detail = String(error?.message ?? error)
      log(`邮件指令投递失败（忽略，不影响任何已完成的任务）：${detail}`)
      audit({ event: 'deliver-failed', session: entry.sessionId, uid: message.uid, error: detail })
    }
  }

  /** 处理一封候选邮件：是不是命令、给谁。 */
  function handleMessage(message) {
    const headers = parseHeaders(message.headerText)
    const subject = headers.decoded('subject') ?? ''
    const body = parseMessage(message.headerText, message.bodyText)
    const fresh = extractNewText(body).trim()

    if (fresh === '') {
      log(`收到一封待命期邮件（UID ${message.uid}），但没读出正文，忽略`)
      audit({ event: 'unreadable', uid: message.uid })
      return
    }

    // 带待办令牌的是审批/提问的答复，交给 answerer，这里不碰。
    const waiting = new Set(pendingTokens())
    const allTokens = extractTokens(`${subject}\n${fresh}\n${body}`)
    const tokens = allTokens.filter((token) => waiting.has(token))
    if (tokens.length > 0) {
      log(`待命期收到一封待办回复（UID ${message.uid}，#${tokens[0]}），交给审批/提问通道`)
      return
    }

    // 令牌已经不在待办里，但这仍然是一封「回复」——说明它回复的那个请求
    // 已经被别处结算（界面上点了、按钮点了、或者更早那封回信生效了），
    // 也可能只是个过期令牌。这种信绝不能当命令投进会话：
    // 它是「对某次审批的作答」，不是「给我的新指令」。
    // （不区分令牌新旧：任何 #xxxxxxxx 的回复都不当命令，宁可少投也不乱投。）
    if (allTokens.length > 0 && looksLikeReply(message.headerText)) {
      log(`待命期收到一封回复（UID ${message.uid}，#${allTokens[0]}），但该请求已结算或令牌无效，忽略`)
      audit({ event: 'stale-reply', uid: message.uid, token: allTokens[0] })
      return
    }

    const picked = pickSession(subject, fresh)
    if (picked === null) {
      // 多个会话同时在待命、又没说清给谁：丢掉，绝不猜。
      if (windows.size > 1) {
        log(`待命期收到一封邮件（UID ${message.uid}），但同时有 ${windows.size} 个会话在待命且没点名，`
          + '为免投错会话已忽略（回复时请带上会话名或 id）')
        audit({ event: 'ambiguous', uid: message.uid, candidates: windows.size })
      } else {
        log(`待命期收到一封邮件（UID ${message.uid}），但没有会话在等，忽略`)
      }
      return
    }
    // 收信（IMAP 往返）可能比窗口本身还慢：读到这封时窗口可能刚关，别再投。
    if (!windows.has(picked.entry.sessionId)) {
      log(`待命期收到一封邮件（UID ${message.uid}），但窗口刚好过期，忽略`)
      audit({ event: 'expired-before-delivery', session: picked.entry.sessionId, uid: message.uid })
      return
    }
    void deliver(picked.entry, fresh, message, picked.reason)
  }

  async function tick() {
    if (stopped || windows.size === 0 || watcher === null) {
      stopWatcher()
      return
    }
    polling = true
    try {
      const messages = await watcher.poll({
        filter: (headerText) => screenCommandHeaders(headerText, {
          address: settings.address,
          allowFrom: settings.allowFrom,
        }) !== null,
      })
      lastPollError = null
      for (const message of messages) handleMessage(message)
    } catch (error) {
      const detail = String(error?.message ?? error)
      if (detail !== lastPollError) {
        lastPollError = detail
        log(`待命期收信失败（下轮自动重连重试）：${detail}`)
      }
    } finally {
      polling = false
      if (windows.size > 0) schedule(settings.pollIntervalMs)
      else if (closeRequested) {
        closeRequested = false
        stopWatcher()
      }
    }
  }

  // ---- 窗口 ----

  function expire(sessionId) {
    const entry = windows.get(sessionId)
    if (entry === undefined) return
    windows.delete(sessionId)
    log(`邮件待命结束（${waitMinutes} 分钟内没有新命令）：${sessionId}`)
    audit({ event: 'expired', session: sessionId })
    if (windows.size === 0) stopWatcher()
  }

  /**
   * 开（或顺延）一个会话的待命窗口。完成邮件发出后才调它 —— 没发出去就没有可回的信。
   * @param session - 收尾的会话。
   * @param info - { title }。
   */
  function open(session, info = {}) {
    if (stopped) return
    if (settings.idleAfterMailMs <= 0 || settings.allowMailCommands !== true) return
    if (skipReason(session) !== null) return
    const sessionId = String(session?.id ?? '')
    if (sessionId === '') return

    const previous = windows.get(sessionId)
    if (previous !== undefined) clearTimeout(previous.timer)
    const entry = {
      sessionId,
      title: String(info.title ?? '').trim(),
      openedAt: now().getTime(),
      deadline: now().getTime() + settings.idleAfterMailMs,
      timer: null,
    }
    entry.timer = setTimeout(() => expire(sessionId), settings.idleAfterMailMs)
    entry.timer.unref?.()
    windows.set(sessionId, entry)
    ensureWatcher()
    log(`进入邮件待命：${waitMinutes} 分钟内回邮件即可继续这个会话（${sessionId}）`)
    audit({
      event: previous === undefined ? 'opened' : 'extended',
      session: sessionId,
      title: entry.title,
      minutes: waitMinutes,
    })
  }

  function close(sessionId) {
    const entry = windows.get(String(sessionId))
    if (entry === undefined) return
    clearTimeout(entry.timer)
    windows.delete(String(sessionId))
    if (windows.size === 0) stopWatcher()
  }

  async function stop() {
    stopped = true
    for (const entry of windows.values()) clearTimeout(entry.timer)
    windows.clear()
    stopWatcher()
  }

  return {
    open,
    close,
    stop,
    /** 仅供诊断/测试：现在哪些会话在待命。 */
    windows: () => [...windows.values()].map((entry) => ({
      sessionId: entry.sessionId,
      title: entry.title,
      deadline: entry.deadline,
    })),
  }
}

/**
 * 造一条「邮件命令」的投递器：把一段文字当成用户输入送进指定会话。
 * 用的是 DSH 自己的会话服务（sessionController.prompt），不是伪造事件 ——
 * 所以冷会话会被正常恢复，归档会话照样被拦，权限策略一次都不绕过。
 * @param ctx - 插件上下文。
 * @param settings - readSettings() 的产物。
 * @param timeoutMs - 投递超时（会话忙时不至于永远挂着）。
 * @returns (sessionId, text) => Promise<void>
 */
export function createPromptDeliverer({ ctx, settings, timeoutMs = 60000 }) {
  return async function deliverPrompt(sessionId, text) {
    const controller = typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined
    if (controller === undefined || typeof controller.prompt !== 'function') {
      throw new Error('本部署没有 sessionController，无法把邮件命令投回会话')
    }
    const abort = new AbortController()
    const guard = setTimeout(() => abort.abort(new Error('邮件命令投递超时')), timeoutMs)
    guard.unref?.()
    try {
      await controller.prompt({
        requestId: `mail-cmd-${Date.now()}-${newToken()}`,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text }],
        clientTimeZone: settings.timeZone,
      }, abort.signal)
    } finally {
      clearTimeout(guard)
    }
  }
}
