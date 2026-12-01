// 真实链路试跑：发一封带「直接回信」按钮的审批邮件，等你按发送把回信发回来。
// 用法（在插件目录下）：
//   node tools/try-buttons.mjs                 用配置里的邮箱，发一封「假审批」
//   node tools/try-buttons.mjs --port 8787     指定端口（只在 copy 形态下有用）
//   node tools/try-buttons.mjs --watch 600     最多等 600 秒（默认 900）
//
// 退出码：0 拿到结论 / 3 收信出错 / 4 等超时 / 5 配置问题。
//
// 这封邮件不是真的审批请求：它走的是和真实审批完全一样的 sendMail / 令牌 / IMAP 轮询 /
// 结算代码，只是把「工具」写成了 try-buttons。
//
// 注意：按钮不会替你批准 —— 它只是给你一封写好答案的回信，你必须真的按发送。
// 所以这个脚本要拿到结论，你得真的把回信发出来。
import { readSettings } from '../src/config.mjs'
import { createButtonHub } from '../src/button.mjs'
import { createAnswerer } from '../src/answerer.mjs'
import { sendMail } from '../src/mail-smtp.mjs'
import { MailboxWatcher } from '../src/mail-imap.mjs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const say = (message) => console.log(message)

function argValue(flag, fallback) {
  const index = process.argv.indexOf(flag)
  return index >= 0 && process.argv[index + 1] !== undefined && !process.argv[index + 1].startsWith('--')
    ? process.argv[index + 1]
    : fallback
}

const port = Number(argValue('--port', '8787'))
const watchSeconds = Number(argValue('--watch', '900'))

let settings
try {
  settings = readSettings({
    address: 'sender@example.com',
    to: 'approver@example.com',
    allowFrom: ['approver@example.com'],
    secretsFile: join(here, '..', 'secrets.json'),
    pollIntervalMs: 3000,
    // 0 = 不交给界面，立刻发邮件（这是命令行试跑，没有界面可点）
    desktopFirstMs: 0,
    // 默认 off 形态：邮件里没有任何按钮，只有两行大字答案，整行复制进回信即可。
    mailButtonMode: 'off',
    buttonPort: port,
    buttonHost: '0.0.0.0',
  })
} catch (error) {
  say(`配置有问题：${error?.message ?? error}`)
  process.exit(5)
}

say(`邮箱：${settings.address} → ${settings.to}`)

/** reply / off 形态不需要本地服务；只有 copy 形态才起复制页。 */
let buttonsHub = null

if (settings.mailButtonMode === 'copy') {
  const buttons = createButtonHub({ settings, log: (message) => say(`   · ${message}`) })
  await buttons.ready()
  if (!buttons.usable()) {
    say('按钮服务没起来 —— 这封信里只有正文的手打写法（回信依然能得出结论）。')
  } else {
    say(`复制页服务：${buttons.baseUrl()}（手机需与本机同一网络）`)
  }
  buttonsHub = buttons
} else {
  say('邮件里没有按钮：正文里有两行大字，整行复制其中一行粘进回信即可。')
}

const answerer = createAnswerer({
  settings,
  kind: 'approval',
  deps: {
    sendMail,
    createWatcher: (options) => new MailboxWatcher(options),
    log: (message) => say(`   · ${message}`),
    auditFile: '',
    buttons: buttonsHub,
  },
})

say('\n正在发信…')
// 界面这条路：这台机器上命令行跑，没有可点的界面，所以给一个永不表态的 next。
const answer = answerer.handle(
  {
    toolName: 'try-buttons',
    reason: '复制按钮试跑（不是真的审批请求）',
    callId: 'try-buttons',
    agent: { id: 'try-buttons', session: { id: 'try-buttons', header: { cwd: process.cwd() } } },
  },
  () => new Promise(() => {}),
)

// 报一下本次令牌，方便你在还没收到信时就先知道该回什么。
const deadline0 = Date.now() + 5000
let myToken = null
while (Date.now() < deadline0 && myToken === null) {
  const tokens = answerer.pendingTokens()
  if (tokens.length > 0) myToken = tokens[0]
  else await new Promise((resolve) => setTimeout(resolve, 50))
}
if (myToken !== null) {
  say(`\n本次令牌 #${myToken}`)
  say(`  邮件里的「同意」按钮会给你一封写好「同意 #${myToken}」的回信，按发送即可。`)
  say('  （整行复制它、粘进回信发出来，这个脚本就会拿到结论。）')
}

const timer = setTimeout(() => {
  say(`\n${watchSeconds} 秒内没等到回信结论。`)
  say('注意：邮件里没有按钮 —— 结论只能来自你发出来的那封回信。')
  void answerer.stop()
  void buttonsHub?.close()
  process.exit(4)
}, watchSeconds * 1000)
timer.unref?.()

try {
  const outcome = await answer
  clearTimeout(timer)
  say(`\n收到结论：${outcome}`)
  say(`（${outcome === 'allowed-once' ? '批准：真审批里这一次工具调用会被放行' : '拒绝：真审批里这一次会被驳回'}）`)
  await answerer.stop()
  await buttonsHub?.close()
  process.exit(0)
} catch (error) {
  clearTimeout(timer)
  say(`\n等结论时出错：${error?.message ?? error}`)
  await buttonsHub?.close()
  process.exit(3)
}
