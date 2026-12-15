// 配置读取：把 profile patch 里的 config（可能是 cordis 的即时引用）拍成普通对象，
// 再叠加 secrets 文件（授权码不进 yml，日志里也永不出现）。
import { readFileSync } from 'node:fs'

/** 163 邮箱的默认服务器参数（本插件就是为它写的，别的邮箱改这几项即可）。 */
const DEFAULT_SMTP = { host: 'smtp.163.com', port: 465, secure: true, starttls: false }
const DEFAULT_IMAP = { host: 'imap.163.com', port: 993, secure: true, mailbox: 'INBOX' }

export const DEFAULTS = {
  address: '',                 // 发信/收信的邮箱账号（自收自发时也就是收件人）
  to: '',                      // 收件人；留空 = 发给 address（想「用 A 发给 B」就在这里写 B）
  displayName: 'DSH 审批',
  subjectPrefix: '[DSH 审批]',
  questionSubjectPrefix: '[DSH 提问]',
  // 审批是否同时在界面弹卡。默认 false：审批卡一旦弹出就没有 Host 侧的关闭通道
  // （客户端只在用户点击或该客户端插件卸载时销毁它），邮件批完会一直留在屏幕上。
  showApprovalCard: false,
  // 提问是否同时在界面弹选项卡。默认 false，理由相同且已用源码确认：
  // 客户端只要还握着那条转发请求（card.hasRequest() / hasWaterfall()），就永不删卡，
  // 投影怎么变都没用。所以邮件答完时卡片收不掉 —— 干脆不弹。
  showQuestionCard: false,
  // 桌面优先窗口（毫秒）：>0 时先把请求交给界面，界面在这段时间内没给结论才发邮件。
  // 0 = 老行为（立刻发邮件，不等界面）。设了它就意味着界面卡会弹出来（想让人点）。
  desktopFirstMs: 30000,
  secretsFile: '',             // 放授权码的 JSON 文件；也可直接在 config 里写 authCode
  authCode: '',
  smtp: DEFAULT_SMTP,
  imap: DEFAULT_IMAP,
  pollIntervalMs: 5000,        // 收信箱轮询间隔
  waitMs: 0,                   // 0 = 永不超时（按你的要求：持续等待）
  notifyOnly: false,           // true = 只发通知，回复不作为放行依据
  confirmByEmail: false,       // true = 结论落地后再回一封「已处理」
  notifyOnTurnEnd: true,       // true = 每个任务（turn）结束都发一封完成邮件
  taskEndSubjectPrefix: '[DSH 完成]',
  taskEndDisplayName: 'DSH 完成', // 完成邮件的发件人显示名；审批/提问邮件仍用 displayName
  taskEndMaxReplyChars: 0,     // >0 时正文里的答复只保留这么多字（0 = 全文）
  // 交付文件恰好 1–2 个时，把文件本体作为邮件附件附上（只认 present 声明的交付物）。
  // 更多/更少都退回只列文件名；读不到、超限的文件自动跳过，绝不影响发信。
  taskEndAttachDeliverables: true,
  taskEndAttachMaxBytes: 20 * 1024 * 1024, // 单个附件上限（字节）；0 = 不限（仍有 25MB 总量硬顶）
  taskEndAttachWhitelist: [],  // 允许附上的扩展名（如 ['.pdf', '.docx']）；空 = 不限制
  // 发信之后的「空窗等待」：完成邮件发出后先等 idleWaitMs，这段时间里来的邮件回复
  // 仍然能放行/作答（因为待办还挂着）；有回复就继续，没回复就收摊。
  idleAfterMailMs: 1800000,    // 0 = 不等，发完就结束
  afterMailPromptPrefix: '[邮件指令]',
  // 邮件指令（不是对某个待办令牌的回复）要不要当作一句话的输入交给会话。
  allowMailCommands: true,
  allowFrom: [],               // 额外允许的发件人（默认只认 address）
  auditFile: '',               // 审计 JSONL；留空则放在插件目录 audit/audit.jsonl
  language: 'zh',
  timeZone: 'Asia/Shanghai',   // 邮件里展示时间用的时区
  // ---- 邮件里的按钮 ----
  // 默认 'off'：邮件里**没有任何按钮、没有任何链接**，只有两行大字答案让你整行复制。
  // 形态：'off'   = 纯文字（默认，推荐：不依赖网络 / 端口 / 手机系统）；
  //       'reply' = 额外给两个 mailto 按钮（点开就是一封填好的回信）；
  //       'copy'  = 额外给两个网页按钮（打开页面把文字送进剪贴板，需手机与电脑同网）。
  mailButtonMode: 'off',
  mailButtons: false,          // 兼容旧写法：只表达「要不要按钮」，缺省跟 mailButtonMode 走
  buttonPort: 0,               // 0 = 随机端口（只 copy 形态需要）
  buttonHost: '0.0.0.0',       // 0.0.0.0 = 局域网可达（手机同 WiFi 能点）；127.0.0.1 = 只本机
  buttonBaseUrl: '',           // 手动指定链接前缀（隧道/DDNS）；留空 = 自动取局域网 IP
}

/** 允许的按钮形态。 */
export const BUTTON_MODES = ['reply', 'copy', 'off']

/**
 * 把按钮形态归一化。
 *
 * 优先级：显式写了 `mailButtonMode`（且是合法值）就用它；否则退回 **`off`**。
 * 旧的 `mailButtons: true` 不再能打开按钮 —— 按钮是「点了会打开东西」的东西，
 * 想要它得明确写 `mailButtonMode: reply` 或 `copy`。写错了一律当 `off`，
 * 因为「形态没配对」绝不该让整条审批通道失效，也不该悄悄放出一个链接。
 * @param input - 原始配置。
 * @returns 'reply' | 'copy' | 'off'
 */
export function resolveButtonMode(input) {
  const explicit = String(value(input.mailButtonMode, '') ?? '').trim().toLowerCase()
  if (BUTTON_MODES.includes(explicit)) return explicit
  return 'off'
}

/** cordis 的 Config 字段可能是即时引用（.get()），也可能已是纯值。 */
function value(input, fallback) {
  const raw = input !== null && typeof input === 'object' && typeof input.get === 'function' ? input.get() : input
  return raw === undefined || raw === null ? fallback : raw
}

/** 把可能来自 yml 的对象拍平成正对象。 */
function plain(input) {
  const raw = value(input, undefined)
  if (raw === null || typeof raw !== 'object') return {}
  const out = {}
  for (const key of Object.keys(raw)) out[key] = value(raw[key], undefined)
  return out
}

function numberOr(input, fallback) {
  const raw = Number(value(input, fallback))
  return Number.isFinite(raw) && raw >= 0 ? raw : fallback
}

/**
 * 读取有效配置。
 * @param rawConfig - cordis 传入的 config。
 * @returns 归一化后的配置对象（含从 secrets 文件读到的授权码）。
 * @throws 配置非法时抛错；apply() 会兜住并在 HOST 日志里说明原因。
 */
export function readSettings(rawConfig) {
  const input = rawConfig ?? {}
  const address = String(value(input.address, DEFAULTS.address)).trim()
  const smtp = { ...DEFAULT_SMTP, ...plain(input.smtp) }
  const imap = { ...DEFAULT_IMAP, ...plain(input.imap) }

  const secretsFile = String(value(input.secretsFile, DEFAULTS.secretsFile)).trim()
  let secrets = {}
  if (secretsFile !== '') {
    try {
      secrets = JSON.parse(readFileSync(secretsFile, 'utf8'))
    } catch (error) {
      throw new Error(`读取 secretsFile 失败（${secretsFile}）：${error?.message ?? error}`)
    }
  }

  const authCode = String(value(input.authCode, secrets.authCode ?? DEFAULTS.authCode)).trim()
  if (authCode === '') throw new Error('缺少邮箱授权码：在 config.authCode 或 secretsFile.authCode 里给一个')
  if (address === '' || !/^[^\s@]+@[^\s@]+$/.test(address)) {
    throw new Error(`config.address 必须是完整的邮箱地址，现在是 ${JSON.stringify(address)}`)
  }

  const user = String(value(input.user, secrets.user ?? address)).trim()

  // 收件人：可以不是账号本身（用 A 账号发给 B 邮箱，B 回信回到 A 的收件箱）。
  const to = String(value(input.to, DEFAULTS.to)).trim() || address
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    throw new Error(`config.to 必须是完整的邮箱地址，现在是 ${JSON.stringify(to)}`)
  }


  // 按钮形态只解析一次（resolveButtonMode 既要看 mailButtonMode，也要兼容旧的 mailButtons）。
  const buttonMode = resolveButtonMode(input)

  return {
    address,
    to,
    user,
    authCode,
    displayName: String(value(input.displayName, DEFAULTS.displayName)),
    subjectPrefix: String(value(input.subjectPrefix, DEFAULTS.subjectPrefix)),
    questionSubjectPrefix: String(value(input.questionSubjectPrefix, DEFAULTS.questionSubjectPrefix)),
    showApprovalCard: value(input.showApprovalCard, DEFAULTS.showApprovalCard) === true,
    showQuestionCard: value(input.showQuestionCard, DEFAULTS.showQuestionCard) === true,
    // 桌面优先窗口。注意语义：>0 时界面先拿到请求（卡会弹出来），超时才发邮件。
    desktopFirstMs: numberOr(input.desktopFirstMs, DEFAULTS.desktopFirstMs),
    smtp: {
      host: String(smtp.host),
      port: Number(smtp.port),
      secure: smtp.secure !== false,
      starttls: smtp.starttls === true,
    },
    imap: {
      host: String(imap.host),
      port: Number(imap.port),
      secure: imap.secure !== false,
      mailbox: String(imap.mailbox ?? DEFAULTS.imap.mailbox),
    },
    pollIntervalMs: numberOr(input.pollIntervalMs, DEFAULTS.pollIntervalMs),
    waitMs: numberOr(input.waitMs, DEFAULTS.waitMs),
    notifyOnly: value(input.notifyOnly, DEFAULTS.notifyOnly) === true,
    confirmByEmail: value(input.confirmByEmail, DEFAULTS.confirmByEmail) === true,
    notifyOnTurnEnd: value(input.notifyOnTurnEnd, DEFAULTS.notifyOnTurnEnd) === true,
    taskEndSubjectPrefix: String(value(input.taskEndSubjectPrefix, DEFAULTS.taskEndSubjectPrefix)),
    taskEndDisplayName: String(value(input.taskEndDisplayName, DEFAULTS.taskEndDisplayName)),
    taskEndMaxReplyChars: numberOr(input.taskEndMaxReplyChars, DEFAULTS.taskEndMaxReplyChars),
    taskEndAttachDeliverables: value(input.taskEndAttachDeliverables, DEFAULTS.taskEndAttachDeliverables) === true,
    taskEndAttachMaxBytes: numberOr(input.taskEndAttachMaxBytes, DEFAULTS.taskEndAttachMaxBytes),
    taskEndAttachWhitelist: Array.isArray(value(input.taskEndAttachWhitelist, DEFAULTS.taskEndAttachWhitelist))
      ? value(input.taskEndAttachWhitelist, DEFAULTS.taskEndAttachWhitelist).map((item) => String(item).trim().toLowerCase()).filter((item) => item !== '')
      : DEFAULTS.taskEndAttachWhitelist,
    idleAfterMailMs: numberOr(input.idleAfterMailMs, DEFAULTS.idleAfterMailMs),
    afterMailPromptPrefix: String(value(input.afterMailPromptPrefix, DEFAULTS.afterMailPromptPrefix)),
    allowMailCommands: value(input.allowMailCommands, DEFAULTS.allowMailCommands) === true,
    allowFrom: (value(input.allowFrom, DEFAULTS.allowFrom) ?? []).map((item) => String(item).trim().toLowerCase()),
    auditFile: String(value(input.auditFile, DEFAULTS.auditFile)),
    language: String(value(input.language, DEFAULTS.language)),
    timeZone: String(value(input.timeZone, DEFAULTS.timeZone)),
    // ---- 邮件里的按钮 ----
    mailButtonMode: buttonMode,
    // 兼容字段：只表达「要不要按钮」，默认形态下恒为 false。
    mailButtons: buttonMode !== 'off',
    buttonPort: numberOr(input.buttonPort, DEFAULTS.buttonPort),
    // 空字符串会让 http 监听退回默认；显式给个兜底，免得 yml 里写成空。
    buttonHost: String(value(input.buttonHost, DEFAULTS.buttonHost)).trim() || DEFAULTS.buttonHost,
    buttonBaseUrl: String(value(input.buttonBaseUrl, DEFAULTS.buttonBaseUrl)).trim(),
  }
}
