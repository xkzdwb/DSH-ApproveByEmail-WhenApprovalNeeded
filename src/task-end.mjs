// 任务结束通知：turn/end 提交后发一封「会话名称（含最初开始时间）+ 最后一次答复 + 附件文件名」的邮件。
// 只读会话日志，不参与审批；发信失败只写日志/审计，绝不影响任务收尾。
//
// 为什么挂在 session/event（post-commit, emit）而不是 agent/turn-stopping（serial）：
// 前者在日志提交后异步通知，SMTP 慢也不会拖住 turn 边界；后者会被 await，网络一抖就卡收尾。
import { appendAudit } from './audit.mjs'
import { newMessageId, contentTypeFor } from './mime.mjs'
import { readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 单封邮件最多列多少个附件名（避免异常会话把正文撑爆）。 */
const MAX_ATTACHMENTS = 50
/** 作为邮件附件时最多带几个交付文件（只挑 present 声明的交付物）。 */
export const MAX_EMBEDDED_ATTACHMENTS = 2
/** 所有附件加起来的硬上限（字节）。163 的总限约 50MB，base64 还要膨胀 4/3，留足余量。 */
const MAX_TOTAL_ATTACHMENT_BYTES = 25 * 1024 * 1024
/** 当前时间超过这个长度就不再挑选新文件（防异常会话把装附件拖成无底洞）。 */
const ATTACHMENT_LOAD_BUDGET_MS = 3000

/** 取消息里的纯文本（reasoning、tool-call 都不算答复）。 */
function textOfMessage(message) {
  const content = message?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text.trim())
    .filter((text) => text !== '')
    .join('\n\n')
    .trim()
}

/** user/message 的 data 就是消息本身；assistant/message 的 data.message 才是消息。 */
function messageOfEvent(event) {
  if (event?.type === 'user/message') return event.data
  if (event?.type === 'assistant/message') return event.data?.message
  return undefined
}

/** 截断到 max 个字符（只用于主题、标题兜底与错误信息）。 */
function shorten(text, max) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (value.length <= max) return value
  return `${value.slice(0, Math.max(0, max - 1))}…`
}

/** 会话最初开始时间：优先 header.createdAt（毫秒），退回首条事件的 time。 */
export function startedAtOf(session) {
  const headerCreated = Number(session?.header?.createdAt)
  if (Number.isFinite(headerCreated) && headerCreated > 0) {
    return new Date(headerCreated < 1e12 ? headerCreated * 1000 : headerCreated)
  }
  try {
    const own = session?.ownEvents?.()
    if (Array.isArray(own)) {
      for (const event of own) {
        const time = Number(event?.time)
        if (Number.isFinite(time) && time > 0) {
          return new Date(time < 1e12 ? time * 1000 : time)
        }
      }
    }
  } catch {
    // 取不到就用当前时间兜底：这只是装饰字段，不能让邮件因为少个时间发不出去。
  }
  return new Date()
}

/**
 * 取本轮的事件。从上一个 turn/end 之后算起 —— turn/start 之前还有 user/message，
 * 只从 turn/start 切会把用户这轮带的附件漏掉。
 * @param session - Session。
 * @param endEvent - 本轮的 turn/end 事件。
 * @returns 本轮事件数组。
 */
export function eventsForTurn(session, endEvent) {
  let events = []
  try {
    const own = session?.ownEvents?.()
    if (Array.isArray(own)) events = own
  } catch {
    events = []
  }
  if (events.length === 0) return endEvent === undefined ? [] : [endEvent]

  let end = -1
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i] === endEvent || (endEvent?.seq !== undefined && events[i].seq === endEvent.seq)) {
      end = i
      break
    }
  }
  if (end < 0) end = events.length - 1

  let start = 0
  for (let i = end - 1; i >= 0; i -= 1) {
    if (events[i].type === 'turn/end') {
      start = i + 1
      break
    }
  }
  return events.slice(start, end + 1)
}

/** Windows 与 POSIX 路径都取最后一段。 */
function fileName(path) {
  const value = String(path ?? '').trim().replace(/[\\/]+$/, '')
  if (value === '') return ''
  const name = value.split(/[\\/]/).pop() ?? ''
  return name.trim()
}

/** present 工具（含带命名空间的注册名）。 */
function isPresentTool(name) {
  return typeof name === 'string' && /^(?:.*[:/])?present$/.test(name)
}

/** arguments 正常是 JSON 字符串；也容忍已经是对象。 */
function parseArguments(value) {
  if (value !== null && typeof value === 'object') return value
  if (typeof value !== 'string') return undefined
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

function addAttachment(list, seen, name, kind) {
  const clean = String(name ?? '').trim()
  if (clean === '') return
  const key = clean.toLowerCase()
  if (seen.has(key)) return
  seen.add(key)
  if (list.length < MAX_ATTACHMENTS) list.push({ name: clean, kind })
}

/**
 * 挑出本轮「值得直接附上」的交付文件名（含路径）。
 * 只认 present 声明的交付物 —— 消息里的 file/image 块没有可靠的磁盘路径，附不了本体。
 * 规则：交付文件恰好 1–2 个时全部入选；更多或没有时一个都不附（退回只列名字）。
 * @param events - 本轮事件。
 * @returns [{ name, path }]。
 */
export function pickEmbeddableDeliverables(events) {
  const deliverables = []
  const seen = new Set()
  for (const event of events) {
    if (event?.type !== 'tool/call' || !isPresentTool(event.data?.name)) continue
    const args = parseArguments(event.data?.arguments)
    const files = Array.isArray(args?.files) ? args.files : []
    for (const file of files) {
      const path = String(file?.path ?? '').trim()
      const name = fileName(path)
      if (path === '' || name === '') continue
      const key = path.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      deliverables.push({ name, path })
    }
  }
  if (deliverables.length === 0 || deliverables.length > MAX_EMBEDDED_ATTACHMENTS) return []
  return deliverables
}

/** 扩展名是否在白名单里（没配白名单 = 不限制）。 */
function whitelisted(name, whitelist) {
  if (whitelist.length === 0) return true
  const base = String(name ?? '').toLowerCase()
  return whitelist.some((ext) => base.endsWith(ext.startsWith('.') ? ext : `.${ext}`))
}

/**
 * 把挑选出的交付文件读成附件。任何一步失败都降级成不附（正文照列文件名），
 * 绝不让附件问题弄丢整封完成通知。
 * @param deliverables - pickEmbeddableDeliverables() 的产物。
 * @param settings - 有效配置。
 * @param log - 日志函数。
 * @returns [{ name, contentType, content(Buffer) }]
 */
export function loadAttachments(deliverables, settings, log = () => {}) {
  if (!Array.isArray(deliverables) || deliverables.length === 0) return []
  const maxBytes = Number(settings?.taskEndAttachMaxBytes ?? 0)
  const whitelist = Array.isArray(settings?.taskEndAttachWhitelist) ? settings.taskEndAttachWhitelist : []
  const attachments = []
  let total = 0
  const budgetEnd = Date.now() + ATTACHMENT_LOAD_BUDGET_MS

  for (const item of deliverables) {
    if (!whitelisted(item.name, whitelist)) {
      log(`交付文件 ${item.name} 不在 taskEndAttachWhitelist 里，只列文件名`)
      continue
    }
    let size = 0
    try {
      size = statSync(item.path).size
    } catch {
      log(`交付文件读不到（${item.path}），只列文件名`)
      continue
    }
    if (maxBytes > 0 && size > maxBytes) {
      log(`交付文件 ${item.name} 有 ${size} 字节，超过 taskEndAttachMaxBytes=${maxBytes}，只列文件名`)
      continue
    }
    if (total + size > MAX_TOTAL_ATTACHMENT_BYTES) {
      log(`附件总量超过 ${MAX_TOTAL_ATTACHMENT_BYTES} 字节上限，${item.name} 只列文件名`)
      continue
    }
    if (Date.now() > budgetEnd) {
      log('装附件超时，剩余文件只列文件名')
      continue
    }
    try {
      attachments.push({ name: item.name, contentType: contentTypeFor(item.name), content: readFileSync(item.path) })
      total += size
    } catch (error) {
      log(`交付文件读取失败（${item.path}），只列文件名：${error?.message ?? error}`)
    }
  }
  return attachments
}

/**
 * 收集一轮的答复与附件文件名。
 * 附件 = 本轮消息里的 file / image 块（用户附件、答复附件） + present 工具声明的交付文件。
 * @param session - Session。
 * @param endEvent - turn/end 事件。
 * @returns { sessionId, cwd, turn, reason, reply, attachments, eventSeq, startedAt }
 */
export function collectTurnReport(session, endEvent) {
  const events = eventsForTurn(session, endEvent)
  const turn = endEvent?.data?.turn
  const attachments = []
  const seen = new Set()

  let reply = ''
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event?.type !== 'assistant/message') continue
    const text = textOfMessage(event.data?.message)
    if (text !== '') {
      reply = text
      break
    }
  }

  for (const event of events) {
    const message = messageOfEvent(event)
    if (message !== undefined) {
      const fromUser = event.type === 'user/message'
      const blocks = Array.isArray(message.content) ? message.content : []
      for (const block of blocks) {
        if (block?.type === 'file' && typeof block.attachment?.name === 'string') {
          addAttachment(attachments, seen, block.attachment.name, fromUser ? '用户附件' : '答复附件')
        } else if (block?.type === 'image' && typeof block.attachment?.name === 'string') {
          addAttachment(attachments, seen, block.attachment.name, fromUser ? '用户图片' : '答复图片')
        }
      }
    }

    if (event?.type === 'tool/call' && isPresentTool(event.data?.name)) {
      const args = parseArguments(event.data?.arguments)
      const files = Array.isArray(args?.files) ? args.files : []
      for (const file of files) {
        const name = fileName(file?.path)
        if (name !== '') addAttachment(attachments, seen, name, '交付文件')
      }
    }
  }

  const cwd = session?.header?.cwd
  return {
    sessionId: String(session?.id ?? '（未知会话）'),
    cwd: typeof cwd === 'string' ? cwd : '',
    turn: Number.isFinite(turn) ? turn : undefined,
    reason: endEvent?.data?.reason,
    reply,
    attachments,
    eventSeq: endEvent?.seq,
    startedAt: startedAtOf(session),
  }
}

/** 标题服务拿不到时的兜底：会话里第一条用户消息的首行。 */
export function fallbackTitle(session) {
  let events = []
  try {
    const own = session?.ownEvents?.()
    if (Array.isArray(own)) events = own
  } catch {
    events = []
  }
  for (const event of events) {
    if (event?.type !== 'user/message') continue
    const text = textOfMessage(event.data)
    if (text === '') continue
    const line = text.split(/\r?\n/).map((item) => item.trim()).find((item) => item !== '')
    if (line !== undefined && line !== '') return shorten(line, 60)
  }
  return '未命名会话'
}

/** 把 turn/end.reason 翻成一句人话。 */
export function describeEndReason(reason) {
  const kind = typeof reason === 'string' ? reason : String(reason?.kind ?? 'unknown')
  const labels = {
    completed: '正常完成',
    aborted: '已中止',
    blocked: '被阻塞',
    error: '出错',
    'max-tokens': '达到长度上限',
    interrupted: '被打断',
    forked: '已分叉',
  }
  let text = labels[kind] ?? `未知原因（${kind}）`
  if (kind === 'aborted') {
    const cause = describeCancelCause(reason?.reason)
    if (cause !== '') text += `：${cause}`
  } else if (kind === 'error') {
    const message = String(reason?.error?.message ?? '').trim()
    if (message !== '') text += `：${shorten(message, 160)}`
  }
  return text
}

function describeCancelCause(cause) {
  const kind = typeof cause === 'string' ? cause : String(cause?.kind ?? '')
  const labels = {
    user: '用户中止',
    parent: '上级中止',
    hook: '钩子中止',
    disposed: '宿主卸载',
    legacy: '旧版中止',
  }
  const base = labels[kind] ?? kind
  const detail = typeof cause?.reason === 'string' ? shorten(cause.reason, 120) : ''
  return detail === '' ? base : `${base}（${detail}）`
}

function formatTime(date, timeZone) {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).format(date)
  } catch {
    return date.toISOString()
  }
}

function escapeHtml(text) {
  return String(text ?? '').replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char])
}

/**
 * 拼任务结束邮件（纯文本 + HTML；交付文件有时会作为附件本体附上）。
 * @param options.settings - readSettings() 的产物。
 * @param options.title - 会话名称。
 * @param options.report - collectTurnReport() 的产物。
 * @param options.now - 当前时间。
 * @param options.embedded - 已作为附件附上的文件名数组（可选）。
 * @returns { subject, text, html }
 */
export function buildTaskEndMail({ settings, title, report, now = new Date(), embedded = [] }) {
  const displayTitle = String(title ?? '').trim() || '未命名会话'
  const subject = `${settings.taskEndSubjectPrefix ?? '[DSH 完成]'} ${shorten(displayTitle, 80)} 任务结束`
  const reason = describeEndReason(report?.reason)
  const attachments = Array.isArray(report?.attachments) ? report.attachments : []
  const fullReply = String(report?.reply ?? '').trim() || '（本轮没有文字答复）'
  const embeddedNames = Array.isArray(embedded) ? embedded.map((item) => String(item)) : []

  const max = Number(settings.taskEndMaxReplyChars ?? 0)
  let reply = fullReply
  if (Number.isFinite(max) && max > 0 && fullReply.length > max) {
    reply = `${fullReply.slice(0, max)}\n\n……（已截断，原文共 ${fullReply.length} 字；完整答复请在 DSH 会话里查看）`
  }

  const isEmbedded = (name) => embeddedNames.some((item) => item.toLowerCase() === String(name).toLowerCase())
  const attachmentLines = attachments.length > 0
    ? attachments.map((item) => `· ${item.name}（${item.kind}${isEmbedded(item.name) ? '，已附上' : ''}）`)
    : ['（无）']

  const attachNote = embeddedNames.length > 0
    ? `（${embeddedNames.length} 个交付文件已作为附件附上；其余文件只列名字）`
    : '（本邮件不带附件本体，只列名字）'

  const startedAt = report?.startedAt instanceof Date ? report.startedAt : (now instanceof Date ? now : new Date())
  const rows = [
    ['会话名称', `${displayTitle}（最初开始时间：${formatTime(startedAt, settings.timeZone)}）`],
    ['会话', report?.sessionId ?? '（未知会话）'],
    ...(report?.cwd ? [['工作区', report.cwd]] : []),
    ...(report?.turn === undefined ? [] : [['轮次', `第 ${report.turn} 轮`]]),
    ['结束原因', reason],
    ['时间', formatTime(now, settings.timeZone)],
  ]

  const text = [
    'DSH 的一个任务已结束。',
    '',
    ...rows.map(([key, value]) => `${key}：${value}`),
    '',
    '【最后一次对话答复】',
    reply,
    '',
    '【附件文件名】',
    attachNote,
    ...attachmentLines,
    '',
    '（附件名只统计本轮出现的文件；会话名称旁是整个对话最初开始的时间）',
  ].join('\n')

  const html = [
    '<div style="font-family:-apple-system,Segoe UI,Microsoft YaHei,sans-serif;font-size:14px;line-height:1.7;color:#222">',
    '<p>DSH 的一个任务已结束。</p>',
    '<table cellpadding="6" cellspacing="0" style="border-collapse:collapse">',
    ...rows.map(([key, value]) => `<tr><td style="color:#666;white-space:nowrap">${escapeHtml(key)}</td><td>${escapeHtml(value)}</td></tr>`),
    '</table>',
    '<p style="margin-top:16px"><b>【最后一次对话答复】</b></p>',
    `<div style="white-space:pre-wrap;border-left:3px solid #ddd;padding-left:10px">${escapeHtml(reply)}</div>`,
    '<p style="margin-top:16px"><b>【附件文件名】</b><br><span style="color:#666;font-size:12px">',
    escapeHtml(attachNote.slice(1, -1)),
    '</span></p>',
    attachments.length > 0
      ? `<ul>${attachments.map((item) => `<li>${escapeHtml(item.name)}（${escapeHtml(item.kind)}${isEmbedded(item.name) ? '，已附上' : ''}）</li>`).join('')}</ul>`
      : '<p style="color:#666">（无）</p>',
    '</div>',
  ].join('\n')

  return { subject, text, html }
}

/**
 * 造一个任务结束通知器。
 * @param options.settings - readSettings() 的产物。
 * @param options.deps - { sendMail, log, auditFile, now }
 * @param options.resolveTitle - (session) => 名称；失败自动退回 fallbackTitle。
 * @returns { handle(session, event), stop(), sentCount() }
 */
export function createTaskEndNotifier({ settings, deps, resolveTitle = fallbackTitle }) {
  const { sendMail, log = () => {}, auditFile, now = () => new Date(), onDelivered } = deps
  const sent = new Set()
  const inFlight = new Set()
  let stopped = false

  /** 子会话不单独通知：它们的收尾会由父任务一并体现，否则一次任务会炸出好几封。 */
  function skipReason(session) {
    if (session === undefined || session === null) return '没有会话'
    const header = session.header
    if (header === undefined || header === null) return '没有会话头'
    if (header.origin === 'subagent') return '子会话'
    if (header.parentSession !== undefined && header.parentSession !== null) return '子会话'
    return null
  }

  async function deliver(session, endEvent) {
    const report = collectTurnReport(session, endEvent)
    let title = '未命名会话'
    try {
      const resolved = resolveTitle(session)
      if (typeof resolved === 'string' && resolved.trim() !== '') title = resolved.trim()
    } catch {
      // 标题只是装饰，失败就用兜底。
      title = fallbackTitle(session)
    }

    const domain = String(settings.address ?? '').split('@')[1] || 'localhost'
    const messageId = newMessageId(domain)

    // 交付文件 1–2 个时直接附上本体；失败/超限/关开关都退回只列名字。
    let embedded = []
    let attachmentsData = []
    if (settings.taskEndAttachDeliverables === true) {
      try {
        const deliverables = pickEmbeddableDeliverables(eventsForTurn(session, endEvent))
        attachmentsData = loadAttachments(deliverables, settings, log)
        embedded = attachmentsData.map((item) => item.name)
      } catch (error) {
        log(`装载交付文件失败（忽略，只列文件名）：${error?.message ?? error}`)
      }
    }

    try {
      const { subject, text, html } = buildTaskEndMail({ settings, title, report, now: now(), embedded })
      await sendMail({
        ...settings.smtp,
        user: settings.user,
        pass: settings.authCode,
        from: settings.address,
        fromName: settings.taskEndDisplayName,
        to: settings.to,
        subject,
        text,
        html,
        messageId,
        attachments: attachmentsData,
        extraHeaders: { 'X-DSH-Task-End': '1' },
        log,
      })
      log(`已发出任务结束邮件：${title}（第 ${report.turn ?? '?'} 轮，${report.attachments.length} 个附件文件名`
        + `${embedded.length > 0 ? `，已附上 ${embedded.length} 个交付文件：${embedded.join('、')}` : ''}）`)
      if (auditFile) void appendAudit(auditFile, {
        kind: 'task-end',
        messageId,
        session: report.sessionId,
        turn: report.turn,
        end: report.reason?.kind ?? null,
        title,
        attachments: report.attachments.map((item) => item.name),
        embedded: embedded,
      }, log)
      // 邮件真的出去了才开待命窗口：没发出去就没有可回的信。
      if (typeof onDelivered === 'function') {
        try {
          onDelivered(session, { title, report, messageId })
        } catch (error) {
          log(`打开邮件待命窗口失败（忽略）：${error?.message ?? error}`)
        }
      }
    } catch (error) {
      log(`任务结束邮件发送失败（忽略，不影响任务）：${error?.message ?? error}`)
      if (auditFile) void appendAudit(auditFile, {
        kind: 'task-end-failed',
        session: report.sessionId,
        turn: report.turn,
        error: String(error?.message ?? error),
      }, log)
    }
  }

  function handle(session, event) {
    if (stopped || settings.notifyOnTurnEnd !== true) return
    if (event?.type !== 'turn/end') return
    // 分叉只是把进行中的 turn 交出去，不是任务完成。
    if (event.data?.reason?.kind === 'forked') return
    if (skipReason(session) !== null) return

    const key = `${String(session.id)}:${String(event.data?.turn)}`
    if (sent.has(key)) return
    sent.add(key)
    if (sent.size > 500) {
      const oldest = sent.values().next().value
      if (oldest !== undefined) sent.delete(oldest)
    }

    let task
    task = deliver(session, event)
      .catch((error) => log(`任务结束邮件处理失败（忽略）：${error?.message ?? error}`))
      .finally(() => inFlight.delete(task))
    inFlight.add(task)
  }

  async function stop() {
    stopped = true
    if (inFlight.size > 0) await Promise.allSettled([...inFlight])
  }

  return { handle, stop, sentCount: () => sent.size }
}
