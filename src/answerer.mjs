// 应答核心：一套机制，两种用途。
//   审批（approval/request）  → 结论是 allowed-once / rejected
//   提问（user-questions/request）→ 结论是 { answers: [{ id, selected, custom? }] }
//
// 共同点：抢一个一次性令牌 → 发邮件 → 轮询收件箱 → 你把回复发回来 → 带着结论返回。
// 差别只在「邮件怎么渲染」和「回复怎么解释」，所以这两件事做成可替换的适配器。
//
// 结论只有两个来源：**界面**（desktopFirstMs 窗口内点卡）和**邮件回信**（IMAP 轮询）。
// 邮件里的按钮不产生结论 —— 它只是替你写好一封回信（reply 形态，mailto）或者
// 把那行字复制到剪贴板（copy 形态），最终仍要你发出来，走同一条 IMAP 认领路径。// 走的是同一条 IMAP 认领路径。这是刻意的：邮件里的链接只能是 GET，而邮箱会预取链接，
// 「点了就算」等于让扫描器替你批准。
//
// 界面那条路（是否先 next() 交给浏览器）两者不同：
//   · 提问：一定要交给界面（弹选项卡）。你在邮件里答完后，工具调用结束、会话投影关闭，
//     卡片由投影自动收掉 —— 这正是「邮件回复后收回选项按钮」的实现方式。
//   · 审批：卡片一旦弹出就没有 Host 侧的关闭通道（客户端只在用户点击或插件卸载时销毁它），
//     所以默认不弹，免得邮件批完之后屏幕上留一张永远不消失的卡。想要旧的并行模式把
//     showApprovalCard 设成 true。
import { newToken } from './token.mjs'
import { buildNotification } from './notify.mjs'
import { screenHeaders, readDecision } from './decision.mjs'
import { buildQuestionMail, interpretAnswer } from './questions.mjs'
import { appendAudit } from './audit.mjs'
import { newMessageId } from './mime.mjs'
import { parseHeaders, parseMessage, extractNewText } from './mime.mjs'
import { extractTokens } from './token.mjs'

/**
 * 先从邮件里认出「这是哪个待办」。必须先定令牌，才能拿到对应的请求
 * （提问的解析要知道题目与选项，而题目在请求里）。
 * @param headerText - header 区。
 * @param bodyText - 正文区（latin1）。
 * @param tokens - 当前待办令牌集合。
 * @returns 命中的令牌，或 null。
 */
function findToken(headerText, bodyText, tokens) {
  const subject = parseHeaders(headerText).decoded('subject') ?? ''
  const body = parseMessage(headerText, bodyText)
  const fresh = extractNewText(body)
  const open = new Set(tokens)
  const inSubject = extractTokens(subject).filter((token) => open.has(token))
  if (inSubject.length > 0) return inSubject[0]
  const inBody = extractTokens(`${fresh}\n${body}`).filter((token) => open.has(token))
  return inBody[0] ?? null
}

/** 审批的适配器：邮件模板 + 「同意/拒绝」解析。 */
const APPROVAL = {
  label: '审批',
  render: ({ settings, token, req, now, session, buttons }) => buildNotification({ settings, token, req, now, session, buttons }),
  interpret: ({ headerText, bodyText, tokens }) => {
    const result = readDecision({ headerText, bodyText, tokens })
    const value = result.decision === null ? null : result.decision === 'allow' ? 'allowed-once' : 'rejected'
    return { token: result.token, value, note: result.note }
  },
  describeAsked: (req) => `工具 ${req?.toolName ?? '?'}`,
  describeValue: (value) => String(value),
  /** 邮件里给「复制」按钮（只复制文本，不结算）。 */
  buttons: { actions: ['allow', 'deny'] },
}

/** 提问的适配器：选项清单 + 序号/原文/自定义解析。 */
const QUESTION = {
  label: '提问',
  render: ({ settings, token, req, now, session }) => buildQuestionMail({ settings, token, request: req, now, session }),
  interpret: ({ headerText, bodyText, tokens, req }) => interpretAnswer({ headerText, bodyText, tokens, request: req }),
  describeAsked: (req) => `${Array.isArray(req?.questions) ? req.questions.length : 0} 道题`,
  describeValue: (value) => {
    const answers = Array.isArray(value?.answers) ? value.answers : []
    return answers.map((item) => `${item.id}:${item.selected.join('|')}${item.custom === undefined ? '' : '+custom'}`).join(' ')
  },
  // 提问的选项是动态的（每题一组），要出「复制」按钮得按题展开，暂不提供；
  // 邮件里仍然有文案说明怎么回。要加时在这里给出 { actions } 即可。
  buttons: null,
}

/**
 * 造一个应答者。
 * @param options.settings - readSettings() 的产物。
 * @param options.deps - { sendMail, createWatcher, log, auditFile, now, buttons, describeSession }
 *   buttons 是 button.mjs 的 hub（可选）；没有它邮件里就只有手打写法。
 *   describeSession 把会话翻成 { title, startedAt }（可选）；没有它邮件里就少「会话名称」一行。
 * @param options.kind - 'approval' | 'question'
 * @returns { handle(req, next), stop(), pendingCount(), pendingTokens() }
 */
export function createAnswerer({ settings, deps, kind = 'approval' }) {
  const { sendMail, createWatcher, log, auditFile, buttons = null, now = () => new Date(), describeSession = () => null } = deps
  const adapter = kind === 'question' ? QUESTION : APPROVAL

  /** token → { resolve, fail, req, messageId, askedAt } */
  const pending = new Map()
  let watcher = null
  let timer = null
  let polling = false
  let closeRequested = false
  let lastPollError = null

  function audit(record) {
    void appendAudit(auditFile, { kind: adapter.label, ...record }, log)
  }

  /** 生成一个在「待办表」和「按钮表」里都没被占用的令牌。 */
  function uniqueToken() {
    let token = newToken()
    while (pending.has(token) || (buttons !== null && buttons.has(token))) token = newToken()
    return token
  }

  /**
   * 这一类请求能不能给 HTTP 复制按钮：适配器声明了，且按钮服务真的起来了。
   * 注意这只对 `copy` 形态有意义 —— `reply` 形态走 mailto，不需要任何本地服务。
   */
  function buttonsAvailable() {
    return buttons !== null
      && adapter.buttons !== null
      && settings.mailButtonMode === 'copy'
      && buttons.usable()
  }

  /**
   * 把一个待办登记到按钮服务上。**只用于「这个令牌还活着」的判定和页面上的描述**：
   * 点了按钮不会有任何 onClick —— 复制页不结算。
   * 登记失败（令牌撞车）只告警，邮件里仍然有手打写法，不影响主链路。
   */
  function attachButtons(token, entry) {
    if (!buttonsAvailable()) return
    const ok = buttons.attach(token, {
      actions: adapter.buttons.actions,
      // 页面上写「这是哪个请求」，不要写结论（那页不产生结论）。
      describe: () => adapter.describeAsked(entry.req),
    })
    if (!ok) log(`按钮登记失败（令牌 #${token} 已被占用），这封邮件只能用回信方式作答`)
  }

  /** 发通知邮件。失败只告警：界面那条路必须照常可用。 */
  async function notify(token, req) {
    const domain = settings.address.split('@')[1] ?? 'localhost'
    const messageId = newMessageId(domain)
    const entry = pending.get(token)
    if (entry !== undefined) entry.messageId = messageId

    // 按钮链接在渲染时现取：此刻令牌一定已在待办表里，
    // 服务没起来（urlFor 返回 null）就自动退化成「只有手打写法」。
    // 只有 copy 形态才需要链接；reply 形态走 mailto，由 notify.mjs 自己拼。
    const buttonInfo = buttonsAvailable()
      ? {
        allowUrl: buttons.urlFor(token, 'allow'),
        denyUrl: buttons.urlFor(token, 'deny'),
      }
      : null

    const { subject, text, html } = adapter.render({
      settings, token, req, now: now(), buttons: buttonInfo,
      session: describeSession(req?.agent?.session),
    })
    await sendMail({
      ...settings.smtp,
      user: settings.user,
      pass: settings.authCode,
      from: settings.address,
      fromName: settings.displayName,
      to: settings.to,
      subject,
      text,
      html,
      messageId,
      extraHeaders: {
        'X-DSH-Approval': 'notify',
        'X-DSH-Approval-Token': token,
      },
      log,
    })
    // 记下这封信实际给的按钮形态，事后查审计时能分清「点了没反应」属于哪一种。
    const buttonsGiven = settings.mailButtonMode === 'off' || adapter.buttons === null
      ? 'none'
      : settings.mailButtonMode === 'reply'
        ? 'reply'
        : buttonInfo === null ? 'none' : 'copy'
    audit({
      kind: 'asked',
      token,
      messageId,
      what: adapter.describeAsked(req),
      session: req?.agent?.session?.id,
      buttons: buttonsGiven,
    })
    log(`已发出${adapter.label}邮件 #${token}（${adapter.describeAsked(req)}）`)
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
    if (current !== null) void current.close().catch((error) => log(`关闭收信连接失败（忽略）：${error?.message ?? error}`))
  }

  /** 处理一封候选邮件：认令牌 → 出结论。 */
  function handleMessage(message) {
    const tokens = [...pending.keys()]
    const token = findToken(message.headerText, message.bodyText, tokens)
    if (token === null) {
      log(`收到一封像回复的邮件（UID ${message.uid}），但没有待办令牌对得上，忽略`)
      return
    }
    const entry = pending.get(token)
    if (entry === undefined) return
    const result = adapter.interpret({
      headerText: message.headerText,
      bodyText: message.bodyText,
      tokens,
      req: entry.req,
    })
    if (result.token === null) {
      log(`收到一封像回复的邮件（UID ${message.uid}），但令牌对不上，忽略`)
      return
    }
    if (result.value === null || result.value === undefined) {
      log(`#${result.token} 的回复没读明白（${result.note ?? '无结论'}），继续等`)
      audit({ kind: 'unreadable', token: result.token, uid: message.uid, note: result.note })
      return
    }
    pending.delete(result.token)
    // 结论已经从邮件进来了，同一封邮件的按钮立刻作废（再点只会看到「已处理」）。
    if (buttons !== null) buttons.detach(result.token)
    audit({ kind: 'decided', token: result.token, uid: message.uid, result: adapter.describeValue(result.value), source: 'email' })
    log(`按邮件回复 #${result.token}：${adapter.describeValue(result.value)}`)
    entry.resolve(result.value)
  }

  async function tick() {
    if (pending.size === 0 || watcher === null) {
      stopWatcher()
      return
    }
    polling = true
    try {
      const messages = await watcher.poll({
        filter: (headerText) => screenHeaders(headerText, { address: settings.address, allowFrom: settings.allowFrom }) !== null,
      })
      lastPollError = null
      for (const message of messages) handleMessage(message)
    } catch (error) {
      const detail = String(error?.message ?? error)
      if (detail !== lastPollError) {
        lastPollError = detail
        log(`收信失败（下轮自动重连重试）：${detail}`)
      }
    } finally {
      polling = false
      if (pending.size > 0) schedule(settings.pollIntervalMs)
      else if (closeRequested) {
        closeRequested = false
        stopWatcher()
      }
    }
  }

  // ---- 对外接口 ----

  /**
   * 一个待决策请求进来。
   * @param req - approval/request 或 user-questions/request 的请求对象。
   * @param next - 下游应答者（桌面端就是浏览器界面）。
   * @returns 结论：审批是四个词之一；提问是 AskUserQuestionAnswer。
   */
  async function handle(req, next) {
    // 是否同时把请求交给界面。两条通道默认都不交，原因同一个（已用客户端源码确认）：
    // 客户端一旦收到转发请求，卡片就只能由「用户点击 / 客户端自己作答」结束 ——
    // 它 reconcile 时对 card.hasRequest() / card.hasWaterfall() 的卡片直接 continue，永不删除，
    // 投影关不关都没用。所以「邮件答完 ⇒ 卡片自动消失」在转发的前提下做不到；
    // 卡片弹出来却收不掉，比不弹更糟。想弹卡就把对应的开关打开。
    // 桌面优先（desktopFirstMs > 0）：先把请求交给界面，界面在这个窗口内没给结论才发邮件。
    // 它本身就意味着「卡会弹出来」—— 不弹就没人能在 30 秒里点，所以它同时决定 wantsUi。
    const desktopFirstMs = Math.max(0, Number(settings.desktopFirstMs ?? 0))
    const wantsUi = desktopFirstMs > 0
      || (kind === 'question' ? settings.showQuestionCard : settings.showApprovalCard) === true
    const ui = Promise.withResolvers()
    let uiStarted = false
    const startUi = () => {
      if (uiStarted) return
      uiStarted = true
      Promise.resolve().then(() => next()).then(ui.resolve, ui.reject)
    }
    // 「界面这条路到底通不通」：审批在没有应答者时给 unavailable（fail-closed 的常量，
    // 不是人点出来的），提问在没有应答者时直接抛错。两种都说明**这台机器上没有可点的界面**
    // （无浏览器客户端、headless、或客户端插件没加载）——那时桌面优先窗口毫无意义，
    // 必须立刻转邮件，否则整个通道会假死在「等一个不存在的点击」上。
    const seeUi = ui.promise.then(
      (value) => (kind === 'approval' && value === 'unavailable' ? null : { value }),
      () => null,
    )
    if (wantsUi && desktopFirstMs <= 0) startUi()

    const token = uniqueToken()
    if (kind === 'approval' && settings.notifyOnly) {
      pending.set(token, { resolve: () => {}, fail: () => {}, req, messageId: undefined, askedAt: now().toISOString() })
      void notify(token, req)
        .catch((error) => log(`通知邮件发送失败（界面审批不受影响）：${error?.message ?? error}`))
        .finally(() => pending.delete(token))
      startUi()
      return ui.promise
    }

    let settle
    let fail
    const emailAnswer = new Promise((resolve, reject) => {
      settle = resolve
      fail = reject
    })
    // 卸载/中止时这里会 reject；调用方可能已经走开（比如 turn 被中止后），
    // 挂一个空 catch 免得变成 unhandledRejection 把宿主进程带下去。
    void emailAnswer.catch(() => {})
    const entry = { resolve: settle, fail, req, messageId: undefined, askedAt: now().toISOString() }
    pending.set(token, entry)

    // 按钮和待办同时就位：此刻起点按钮即可结算（邮件可能还差几毫秒才发出去）。
    attachButtons(token, entry)

    const onAbort = () => {
      if (pending.delete(token)) {
        if (buttons !== null) buttons.detach(token)
        audit({ kind: 'abandoned', token, reason: 'turn 被中止' })
        fail(new Error('turn 被中止'))
      }
    }
    req?.signal?.addEventListener?.('abort', onAbort, { once: true })

    let graceTimer = null

    /** 真的把邮件发出去；令牌已经没了（界面先答、按钮先点、被中止）就什么都不做。 */
    const send = () => {
      if (!pending.has(token)) return
      ensureWatcher()
      void notify(token, req).catch((error) => {
        if (!pending.delete(token)) return
        if (buttons !== null) buttons.detach(token)
        log(`${adapter.label}邮件发送失败（${uiStarted ? '界面那条路不受影响' : '改由界面处理'}）：${error?.message ?? error}`)
        audit({ kind: 'notify-failed', token, error: String(error?.message ?? error) })
        // 邮件出不去时兜底：回到界面，绝不把请求卡死在无人可见的状态。
        startUi()
      })
    }

    /** 取消 30 秒窗口（界面已经表态，或者界面根本不可用）。 */
    const clearGrace = () => {
      if (graceTimer === null) return false
      clearTimeout(graceTimer)
      graceTimer = null
      return true
    }

    if (desktopFirstMs > 0) {
      // 先让界面拿到请求：先到先算的前提是界面真的有得点。
      startUi()
      audit({ kind: 'desktop-first', token, waitMs: desktopFirstMs })
      graceTimer = setTimeout(() => {
        graceTimer = null
        log(`${adapter.label} #${token} 界面 ${Math.round(desktopFirstMs / 1000)} 秒内没有结论，改发邮件`)
        send()
      }, desktopFirstMs)
      graceTimer.unref?.()
    } else {
      send()
    }

    // 界面先表态（给了结论 / 证明自己不存在）就撤掉 30 秒窗口；
    // 证明自己不存在时立刻发信，不必白等那 30 秒。
    void seeUi.then((seen) => {
      if (graceTimer === null) return
      if (seen === null) {
        if (clearGrace()) {
          log(`${adapter.label} #${token} 这台机器上没有可点的界面，立刻改发邮件`)
          audit({ kind: 'no-desktop', token })
        }
        send()
      } else {
        clearGrace()
      }
    })

    try {
      const first = await Promise.race([seeUi, emailAnswer.then((value) => ({ value }))])
      // 界面那条路不通：从现在起只等邮件/按钮，别的什么都不做。
      const outcome = first === null ? await emailAnswer : first.value
      clearGrace()
      audit({ kind: 'settled', token, result: adapter.describeValue(outcome), source: uiStarted ? 'race' : 'email' })
      return outcome
    } finally {
      clearGrace()
      pending.delete(token)
      // 请求结束了，链接一律作废：再点只会看到「已处理」。
      if (buttons !== null) buttons.detach(token)
      req?.signal?.removeEventListener?.('abort', onAbort)
    }
  }

  /** 插件卸载/停用时调用：放掉所有等待与连接。 */
  async function stop() {
    for (const [token, entry] of [...pending.entries()]) {
      pending.delete(token)
      if (buttons !== null) buttons.detach(token)
      entry.fail(new Error('approval-email 已卸载，等待中的请求已放掉'))
    }
    stopWatcher()
  }

  return {
    handle,
    stop,
    pendingCount: () => pending.size,
    /** 仅供诊断：现在正在等哪些令牌。 */
    pendingTokens: () => [...pending.keys()],
  }
}
