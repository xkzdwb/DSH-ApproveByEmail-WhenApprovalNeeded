// 通知邮件的文案。纯文本与 HTML 两份，内容一致——手机、网页、客户端都看得清。
//
// 默认形态是**纯文字、没有任何按钮、没有任何链接**（mailButtonMode: 'off'）：
// 正文里把「同意 #令牌」和「拒绝 #令牌」各自单独排成一行、字号放大、放进虚线框里，
// 你整行复制、粘进回信发出来即可。这条路径不依赖网络、不依赖端口、不依赖手机系统。
//
// 为什么默认不再放按钮：
//   · 邮件里的「按钮」只能是超链接 —— 点它必然「打开一个东西」。要么打开网页（还要求手机和
//     电脑同一个 WiFi），要么拉起邮件应用。两种都不是「点一下就把字拿到手」。
//   · 复制本来就只要「一行字」。把它排大、单独成行、框起来，长按整行选中就完成了，
//     比「点开一层再复制」少一步，也不引入任何新的失败点。
//
// 下面仍保留 reply / copy 两种形态的实现，但它们**默认关闭**，只有显式写
// mailButtonMode: 'reply' | 'copy' 才会启用。两种形态都不产生结论 ——
// 结论永远只有一个来源：你发出去的那封回信。
import { COPY_HINT } from './button.mjs'

/** 按配置时区格式化时间。 */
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

/** 从请求里尽量挖出「这是哪个会话、哪个工作区」，挖不到就写未知。 */
export function requestContext(req) {
  const session = req?.agent?.session
  const cwd = session?.header?.cwd ?? session?.cwd ?? session?.meta?.cwd ?? undefined
  return {
    tool: String(req?.toolName ?? '(未知工具)'),
    reason: String(req?.reason ?? req?.displayReason ?? '（未提供原因）'),
    callId: req?.callId === undefined ? '（无）' : String(req.callId),
    sessionId: String(session?.id ?? '（未知会话）'),
    workspace: cwd === undefined ? '（未知）' : String(cwd),
    agentId: String(req?.agent?.id ?? '（未知）'),
  }
}

/**
 * 「会话名称（最初开始时间：…）」这一行 —— 审批/提问邮件里带上它，
 * 手机上就知道这封是在替哪个对话问你。会话名与时间由 plugin.js 的 describeSession
 * 取好传进来（标题服务 + startedAtOf），这里只管排版。
 * @param session - { title, startedAt }，或 null / 取不到。
 * @param timeZone - 配置时区。
 * @returns `写周报（最初开始时间：2026/11/09 13:33:12）`；一样都没有时返回 null（邮件少一行而已）。
 */
export function sessionNameLine(session, timeZone) {
  const title = String(session?.title ?? '').trim()
  const startedAt = session?.startedAt instanceof Date ? session.startedAt : null
  if (title === '' && startedAt === null) return null
  return `${title === '' ? '（未命名会话）' : title}（最初开始时间：${startedAt === null ? '（未知）' : formatTime(startedAt, timeZone)}）`
}

/**
 * 造一个 mailto: 链接 —— 点开就是「已经填好正文的回信」。
 *
 * 只有显式启用 reply 形态才会用到它。关键点：主题必须带 `Re:`。回复的认定
 * （decision.mjs 的 screenHeaders）要求 In-Reply-To / References 头或 `Re:` 前缀，
 * 而 mailto 打开的是**新写**的信，拿不到 In-Reply-To。
 *
 * @param options.to - 收件人（回信要落到插件的收件箱）。
 * @param options.subject - 原主题（会自动加上 `Re: `）。
 * @param options.body - 正文，如「同意 #a1b2c3d4」。
 * @returns `mailto:` 开头的完整链接。
 */
export function buildReplyMailto({ to, subject, body }) {
  const replySubject = /^\s*(re|答复|答覆|回复|回覆)\s*[:：]/i.test(String(subject ?? ''))
    ? String(subject ?? '')
    : `Re: ${String(subject ?? '')}`
  // 地址用 encodeURI：保留 `@` 和 `.`，只转义真有问题的字符（RFC 6068 里 addr-spec 原样写）。
  // 主题/正文用 encodeURIComponent，换行会变成 %0A，各家邮件客户端都认。
  const address = encodeURI(String(to ?? '')).replace(/\?/g, '%3F').replace(/&/g, '%26')
  return `mailto:${address}?subject=${encodeURIComponent(replySubject)}&body=${encodeURIComponent(body)}`
}

/**
 * 把一行「要复制的话」渲染成 HTML：字号放大、独占一行、虚线框起来。
 *
 * 三个细节都是为了「整行复制」：
 *   · `user-select:all` —— iOS Safari 上长按能一次选中整个元素，不用拖选区；
 *   · 框内只有那行字本身，任何说明文字都放在框**外面**，免得复制出来带着多余的话；
 *   · 等宽字体 + 大字号，令牌里的 0/o、1/l 不容易看错。
 * @param text - 要复制的文字（如「同意 #a1b2c3d4」）。
 * @returns HTML 片段。
 */
function copyLine(text) {
  return `<div style="margin:0 0 18px;padding:16px 18px;border-radius:12px;background:#f0f3f6;border:1px dashed #c8ced8;text-align:center;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:24px;font-weight:700;line-height:1.5;letter-spacing:.5px;color:#1b1c1f;-webkit-user-select:all;user-select:all">${escapeHtml(text)}</div>`
}

/**
 * 拼通知邮件。
 * @param options.settings - 归一化配置。
 * @param options.token - 一次性令牌（不带 `#`）。
 * @param options.req - approval/request 的请求对象。
 * @param options.now - 当前时间。
 * @param options.session - 可选：{ title, startedAt }（会话名 + 整个对话最初开始的时间）。
 * @param options.buttons - 可选：copy 模式用 { allowUrl?, denyUrl? }。默认形态（off）用不到。
 * @returns { subject, text, html }
 */
export function buildNotification({ settings, token, req, now = new Date(), session = null, buttons = null }) {
  const info = requestContext(req)
  const time = formatTime(now, settings.timeZone)
  const sessionLine = sessionNameLine(session, settings.timeZone)
  const marked = `#${token}`
  const subject = `${settings.subjectPrefix} ${marked} 需要你批准：${info.tool}`

  // 按钮形态：默认 'off'（纯文字、零按钮、零链接）。
  // 老配置里只有 mailButtons 布尔值，现在不再能从它打开按钮 —— 必须显式写形态。
  const mode = settings.mailButtonMode ?? 'off'
  const allowBody = `同意 ${marked}`
  const denyBody = `拒绝 ${marked}`

  const useCopy = mode === 'copy' && buttons?.allowUrl != null && buttons?.denyUrl != null
  const useReply = mode === 'reply'

  /** reply 形态：点开就是一封填好的回信。其它形态下不用（也不会渲染出链接）。 */
  const allowHref = useReply ? buildReplyMailto({ to: settings.address, subject, body: allowBody }) : buttons?.allowUrl ?? null
  const denyHref = useReply ? buildReplyMailto({ to: settings.address, subject, body: denyBody }) : buttons?.denyUrl ?? null

  const hasButtons = (useCopy && allowHref !== null && denyHref !== null) || useReply

  // ---- 纯文本 ----
  // 两个答案各自独占一行、前后留空行：这样在手机邮件应用里长按一行就是完整的一行字，
  // 不会连带选中相邻内容，也不会把「批准：」这类前缀一起复制进去。
  const text = [
    'DSH 需要你批准一次操作。',
    '',
    `令牌：${marked}`,
    `工具：${info.tool}`,
    `原因：${info.reason}`,
    `调用：${info.callId}`,
    ...(sessionLine === null ? [] : [`会话名称：${sessionLine}`]),
    `会话：${info.sessionId}`,
    `工作区：${info.workspace}`,
    `时间：${time}`,
    '',
    '【怎么回】直接回复本邮件，正文只写下面其中一行（整行复制，别加别的字）：',
    '',
    allowBody,
    '',
    denyBody,
    '',
    ...(hasButtons ? [
      useReply
        ? `（上面两个按钮也可以：点「同意」会打开一封已经写好「${allowBody}」的回信，按发送即可。）`
        : `（上面两个按钮只是把那行字复制到剪贴板，不会替你批准。）`,
      '',
    ] : []),
    '说明：',
    '· 批准只对这一次操作有效，不记忆、不永久放行。',
    '· DSH 界面上的审批弹窗同时有效，邮件与界面哪个先回，就按哪个算。',
    '· 受 DSH 审批接口限制，本邮件不含具体命令与参数，只有工具名与请求原因。',
    `· 认令必须带令牌 ${marked}；令牌不符、发件人不符的回复一律忽略。`,
  ].join('\n')

  const rows = [
    ['工具', info.tool],
    ['原因', info.reason],
    ['调用', info.callId],
    ...(sessionLine === null ? [] : [['会话名称', sessionLine]]),
    ['会话', info.sessionId],
    ['工作区', info.workspace],
    ['时间', time],
  ]

  const buttonCell = (href, label, background) => `<td style="padding:0 6px 0 0" width="50%">
        <a href="${escapeHtml(href)}" style="display:block;padding:15px 10px;border-radius:11px;background:${background};color:#fff;text-align:center;font-size:16px;font-weight:700;text-decoration:none">${label}</a>
      </td>`

  const buttonBlock = hasButtons && allowHref !== null && denyHref !== null
    ? `<table cellpadding="0" cellspacing="0" style="border-collapse:separate;width:100%;margin:4px 0 8px"><tr>
      ${buttonCell(allowHref, useReply ? '同意（直接回信）' : '复制「同意」', '#1f7a4d')}
      ${buttonCell(denyHref, useReply ? '拒绝（直接回信）' : '复制「拒绝」', '#b4362f')}
    </tr></table>
    <p style="color:#8a8f98;font-size:12px;margin:0 0 14px;line-height:1.7">${
      useReply
        ? '按钮只负责把回信写好，<b>不会</b>替你发送、也不会替你批准 —— 按发送那一刻才算数。'
        : '按钮只把那行字复制到剪贴板，<b>不会</b>替你批准或拒绝；复制后粘进回信发出来才算数。'
    }</p>`
    : ''

  // ---- HTML ----
  // 命令行用 copyLine 渲染：大字、独占一行、虚线框，长按即整行选中。
  const html = [
    '<div style="font-family:-apple-system,Segoe UI,Microsoft YaHei,sans-serif;font-size:14px;line-height:1.7;color:#222;max-width:540px">',
    '<p style="margin:0 0 12px">DSH 需要你批准一次操作。</p>',
    `<p style="font-size:18px;font-weight:700;letter-spacing:1px;margin:0 0 18px">令牌：${marked}</p>`,
    buttonBlock,
    '<table cellpadding="6" cellspacing="0" style="border-collapse:collapse;font-size:13px">',
    ...rows.map(([key, val]) => `<tr><td style="color:#666;white-space:nowrap;vertical-align:top">${escapeHtml(key)}</td><td>${escapeHtml(val)}</td></tr>`),
    '</table>',
    '<p style="margin:22px 0 8px"><b>回复本邮件，正文只写下面其中一行</b>（整行复制即可）：</p>',
    '<p style="margin:0 0 6px;font-size:12px;color:#8a8f98">要批准 → 复制这一行：</p>',
    copyLine(allowBody),
    '<p style="margin:0 0 6px;font-size:12px;color:#8a8f98">要拒绝 → 复制这一行：</p>',
    copyLine(denyBody),
    `<p style="color:#666;font-size:12px;margin:16px 0 0;line-height:1.7">批准只对这一次操作有效；界面弹窗同时有效，先到先算；本邮件不含具体命令与参数。${useCopy ? ` ${COPY_HINT}` : ''}</p>`,
    '</div>',
  ].join('\n')

  return { subject, text, html }
}

function escapeHtml(text) {
  return String(text ?? '').replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char])
}
