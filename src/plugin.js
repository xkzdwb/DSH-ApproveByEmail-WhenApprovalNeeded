// DSH 插件入口：把「邮件通道」挂到两个瀑布的最外层。
//   approval/request        审批（提权、写工作区外……）
//   user-questions/request  提问（AI 给出选项让你选）
//
// 为什么是 prepend：桌面端这两个事件都已经有最终应答者（浏览器界面，经 dsh-api-remotes 转发），
// 它会把请求整个吃掉。不抢在最外层，邮件永远发不出去。
//
// 装配（~/.dsh/profiles/desktop/cordis.patch.yml 的 insert 列表）：
//   - id: approval-email
//     name: "<插件目录>/src/plugin.js"
//     config:
//       address: sender@example.com
//       secretsFile: "<插件目录>/secrets.json"
//       pollIntervalMs: 5000
// 改完需要重启 DSH 才会加载（插件在 HOST 启动时装载）。
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readSettings } from './config.mjs'
import { createAnswerer } from './answerer.mjs'
import { sendMail } from './mail-smtp.mjs'
import { MailboxWatcher } from './mail-imap.mjs'
import { createTaskEndNotifier, fallbackTitle, startedAtOf } from './task-end.mjs'
import { createMailCommander, createPromptDeliverer } from './followup.mjs'
import { createButtonHub } from './button.mjs'

const name = 'approval-email'
const inject = ['approval']
const here = dirname(fileURLToPath(import.meta.url))

/**
 * 插件入口。整体兜一层：本插件属于「多一条路」，配置写错不该把 DSH 启动拖下水——
 * 失败时只在 HOST 日志里说明，界面审批照常。
 * @param ctx - cordis 上下文。
 * @param rawConfig - profile patch 里的 config。
 */
function apply(ctx, rawConfig) {
  const log = (message) => console.warn(`[${name}] ${message}`)

  let settings
  try {
    settings = readSettings(rawConfig)
  } catch (error) {
    log(`配置不可用，插件未挂载（界面审批不受影响）：${error?.message ?? error}`)
    return
  }

  // 邮件里的「同意 / 拒绝」按钮。
  //   reply 形态（默认）：mailto 直链，点开就是填好的回信 —— 不需要本地 HTTP 服务，
  //                       也不需要手机和电脑同网，所以这里连监听都不开。
  //   copy  形态：起 HTTP 服务，点开页面把文字送进剪贴板（需要手机与电脑同一个 WiFi）。
  // 服务起不来（端口被占、权限不够）也不影响主链路：邮件退化成只有正文手打写法。
  const buttons = settings.mailButtonMode === 'copy' ? createButtonHub({ settings, log }) : null

  // 会话名：优先 DSH 的标题服务（它可能比本插件晚注册，所以发信时再取，不能挂载时取一次），
  // 标题还没生成时退回首条用户消息。审批/提问邮件和完成邮件共用这一份。
  const titleOf = (session) => {
    try {
      const titleService = typeof ctx.get === 'function' ? ctx.get('sessionTitle') : undefined
      const title = titleService?.get?.(session)?.title
      if (typeof title === 'string' && title.trim() !== '') return title.trim()
    } catch {
      // 标题服务不可用时退回首条用户消息，不影响邮件本身。
    }
    return fallbackTitle(session)
  }

  /** 审批/提问邮件里要带的「会话名 + 整个对话最初开始的时间」；取不到就返回 null。 */
  const describeSession = (session) => {
    if (session === undefined || session === null) return null
    try {
      return { title: titleOf(session), startedAt: startedAtOf(session) }
    } catch {
      return null
    }
  }

  const deps = {
    sendMail,
    createWatcher: (options) => new MailboxWatcher(options),
    log,
    buttons,
    describeSession,
    auditFile: settings.auditFile === '' ? join(here, '..', 'audit', 'audit.jsonl') : settings.auditFile,
  }

  const approvals = createAnswerer({ settings, deps, kind: 'approval' })
  const questions = createAnswerer({ settings, deps, kind: 'question' })

  // 完成邮件之后的邮件待命：窗口期内回的邮件当成一句话输入投回那个会话。
  // 带待办令牌的信不在这里处理（那是审批/提问的答复），由上面两个 answerer 认领。
  const commander = createMailCommander({
    settings,
    deps: {
      createWatcher: deps.createWatcher,
      log,
      auditFile: deps.auditFile,
      deliverPrompt: createPromptDeliverer({ ctx, settings }),
      pendingTokens: () => [...approvals.pendingTokens(), ...questions.pendingTokens()],
    },
  })

  // 任务结束通知：监听 post-commit 的 session/event，只处理 turn/end，发信不阻塞 turn 边界。
  const taskEnds = createTaskEndNotifier({
    settings,
    deps: {
      ...deps,
      // 完成邮件发出后开（或顺延）该会话的待命窗口。
      onDelivered: (session, info) => commander.open(session, info),
    },
    resolveTitle: titleOf,
  })
  if (settings.notifyOnTurnEnd) {
    ctx.on('session/event', (session, event) => taskEnds.handle(session, event))
  }

  ctx.on('approval/request', (req, next) => approvals.handle(req, next), { prepend: true })

  // 提问服务由 dsh-user-questions 提供；没有这个服务的部署里，这一段自动不生效。
  ctx.inject(['userQuestions'], (scope) => {
    scope.on('user-questions/request', (req, next) => questions.handle(req, next), { prepend: true })
  })

  ctx.effect(() => () => {
    log('正在卸载：放掉等待中的审批/提问、待命窗口与收信连接')
    void approvals.stop()
    void questions.stop()
    void taskEnds.stop()
    void commander.stop()
    void buttons?.close()
  }, `${name}: 邮件审批、提问、任务结束通知与邮件待命`)

  log(`已挂载：${settings.address}（SMTP ${settings.smtp.host}:${settings.smtp.port}，IMAP ${settings.imap.host}:${settings.imap.port}，`
    + `轮询 ${settings.pollIntervalMs}ms，${settings.waitMs === 0 ? '永不超时' : `${settings.waitMs}ms 超时`}`
    + `${settings.notifyOnly ? '，仅通知模式' : ''}`
    + `，桌面优先 ${settings.desktopFirstMs === 0 ? '关（邮件即刻发）' : `${Math.round(settings.desktopFirstMs / 1000)} 秒`}`
    + `，任务结束邮件${settings.notifyOnTurnEnd ? `开${settings.taskEndAttachDeliverables ? '（交付文件 1–2 个时随信附上）' : ''}` : '关'}`
    + `，邮件待命${settings.idleAfterMailMs === 0 ? '关' : `${Math.round(settings.idleAfterMailMs / 60000)} 分钟`}`
    + `，审批界面卡${settings.showApprovalCard ? '开' : '关'}，提问界面卡${settings.showQuestionCard ? '开' : '关'}`
    + `，邮件按钮${settings.mailButtonMode === 'off' ? '关' : settings.mailButtonMode === 'copy' ? '复制形态（点开网页，需同网）' : '回信形态（点开即一封填好的回信）'}）`)
}

export { apply, inject, name }
