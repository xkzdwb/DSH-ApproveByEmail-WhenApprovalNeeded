// 端到端自测：自发自收一封带「复制」按钮的审批邮件 → 从收件箱里取回 → 打开复制页
// 验证它给出正确的那行字且**不结算** → 再按真实路径回一封信 → 确认结论落地。
//
// 用法（在插件目录下）：node tools/e2e-buttons.mjs
// 退出码：0 全链路通 / 4 超时没收到信 / 3 其它失败。
import { readSettings } from '../src/config.mjs'
import { createButtonHub } from '../src/button.mjs'
import { createAnswerer } from '../src/answerer.mjs'
import { sendMail } from '../src/mail-smtp.mjs'
import { MailboxWatcher, ImapClient } from '../src/mail-imap.mjs'
import { encodeHeader, decodeWords, splitMultipart, decodeTransfer, decodeCharset, parseHeaders } from '../src/mime.mjs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const say = (m) => console.log(m)
const PORT = 8899

/** 等 answerer 把令牌登记进待办表。 */
async function waitForToken(answerer, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const tokens = answerer.pendingTokens()
    if (tokens.length > 0) return tokens[0]
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return null
}

const settings = readSettings({
  address: 'sender@example.com',
  to: 'sender@example.com',          // 自发自收：同一收件箱，方便把信取回来
  allowFrom: ['sender@example.com'],
  secretsFile: join(here, '..', 'secrets.json'),
  pollIntervalMs: 2000,
  desktopFirstMs: 0,
  // 这个脚本要真的去 GET 按钮链接、验证「打开页面不结算」，所以必须用 copy 形态；
  // 默认的 reply 形态给的是 mailto，没法 fetch。
  mailButtonMode: 'copy',
  buttonPort: PORT,
  buttonHost: '0.0.0.0',
})

const buttons = createButtonHub({ settings, log: (m) => say(`   · ${m}`) })
await buttons.ready()
if (!buttons.usable()) {
  say('按钮服务没起来，本测试无法继续（端口被占？）')
  process.exit(3)
}
say(`[1/6] 复制按钮服务就绪：${buttons.baseUrl()}`)

const answerer = createAnswerer({
  settings,
  kind: 'approval',
  deps: {
    sendMail,
    createWatcher: (options) => new MailboxWatcher(options),
    log: (m) => say(`   · ${m}`),
    auditFile: '',
    buttons,
  },
})

let settled = false
const answer = answerer.handle(
  { toolName: 'e2e-buttons', reason: '复制按钮端到端自测', callId: 'e2e', agent: { id: 'e2e', session: { id: 'e2e', header: { cwd: process.cwd() } } } },
  () => new Promise(() => {}),
)
void answer.then(() => { settled = true }, () => { settled = true })
say('[2/6] 已发出带复制按钮的审批邮件，等它到收件箱')

const myToken = await waitForToken(answerer)
if (myToken === null) {
  say('没能拿到本次令牌')
  process.exit(3)
}
say(`       本次令牌 #${myToken}`)

// 按令牌精确定位这封信 —— 不依赖 UID 水位线，也不会误抓历史邮件。
// （163 投递很快，信可能在水位线建好之前就到了，那样增量轮询会把它当历史邮件跳过。）
let found = null
const deadline = Date.now() + 90000
while (Date.now() < deadline && found === null) {
  const probe = await ImapClient.connect({ host: settings.imap.host, port: settings.imap.port, secure: true })
  try {
    await probe.login(settings.user, settings.authCode)
    await probe.identify()
    await probe.select(settings.imap.mailbox)
    const uids = (await probe.searchAll()).slice(-40).reverse()
    for (const uid of uids) {
      const headerText = await probe.fetchSection(uid, 'HEADER')
      if (!headerText.includes('X-DSH-Approval: notify')) continue
      const subject = decodeWords(/^Subject:\s*(.*)$/im.exec(headerText)?.[1]?.trim() ?? '')
      if (!subject.includes(`#${myToken}`)) continue
      const bodyText = await probe.fetchSection(uid, 'TEXT')
      found = { uid, headerText, bodyText }
      break
    }
  } finally {
    await probe.logout()
  }
  if (found === null) await new Promise((r) => setTimeout(r, 2000))
}

if (found === null) {
  say('90 秒内没在收件箱最近 40 封里找到本次那封审批邮件')
  await answerer.stop()
  await buttons.close()
  process.exit(4)
}
say(`[3/6] 收到邮件 UID ${found.uid}`)

// 解出 HTML part，抽 href。
// 注意：不能用 parseMessage —— 它按设计只返回纯文本（供读回复用），看不到按钮。
let html = ''
{
  const headers = parseHeaders(found.headerText)
  const boundary = /boundary="?([^"\r\n;]+)"?/i.exec(headers.get('content-type') ?? '')?.[1]
  if (boundary !== undefined) {
    for (const part of splitMultipart(found.bodyText, boundary)) {
      const partHeaders = parseHeaders(part.headerText)
      const type = partHeaders.get('content-type') ?? ''
      if (!/text\/html/i.test(type)) continue
      const charset = /charset="?([^";]+)"?/i.exec(type)?.[1] ?? 'utf-8'
      html = decodeCharset(decodeTransfer(part.body, partHeaders.get('content-transfer-encoding')), charset)
    }
  }
}
if (html === '') {
  say('这封邮件里没有 HTML part —— 按钮没渲染出来')
  await answerer.stop()
  await buttons.close()
  process.exit(3)
}

const hrefs = [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1])
say(`       正文里 ${hrefs.length} 个按钮链接：`)
for (const href of hrefs) say(`         ${href.length > 90 ? `${href.slice(0, 90)}…` : href}`)

const allowHref = hrefs.find((h) => h.startsWith('http') && h.includes('/allow?'))
const denyHref = hrefs.find((h) => h.startsWith('http') && h.includes('/deny?'))
if (allowHref === undefined || denyHref === undefined) {
  say('按钮链接不完整')
  await answerer.stop()
  await buttons.close()
  process.exit(3)
}

say('[4/6] 打开复制页，确认给出正确文字且不结算')
const allowPage = await fetch(allowHref)
const allowHtml = await allowPage.text()
const allowOk = allowPage.status === 200 && allowHtml.includes(`同意 #${myToken}`)
say(`       GET 同意页 → ${allowPage.status}，含「同意 #${myToken}」=${allowHtml.includes(`同意 #${myToken}`)}`)
const denyPage = await fetch(denyHref)
const denyHtml = await denyPage.text()
say(`       GET 拒绝页 → ${denyPage.status}，含「拒绝 #${myToken}」=${denyHtml.includes(`拒绝 #${myToken}`)}`)
if (!allowOk) {
  say('复制页内容不对')
  await answerer.stop()
  await buttons.close()
  process.exit(3)
}

// 关键断言：打开了两个按钮页，请求必须还在等
await new Promise((resolve) => setTimeout(resolve, 800))
if (settled) {
  say('打开复制页竟然结算了请求 —— 这是必须修的副作用')
  await buttons.close()
  process.exit(3)
}
say('       请求仍在等待 ✓（打开了两个按钮页，但没有任何结论产生）')

say('[5/6] 按真实路径回一封信（模拟你复制后粘进回信）')
{
  // 用插件的 SMTP 通道回到自己的收件箱，主题做成回复，正文就是复制到的那行字
  await sendMail({
    ...settings.smtp,
    user: settings.user,
    pass: settings.authCode,
    from: settings.address,
    fromName: 'e2e 回信',
    to: settings.address,
    subject: `Re: [DSH 审批] #${myToken} 需要你批准：e2e-buttons`,
    text: `同意 #${myToken}`,
    messageId: `<e2e-reply-${Date.now()}@163.com>`,
    extraHeaders: { 'In-Reply-To': '<e2e@163.com>' },
    log: (m) => say(`   · ${m}`),
  })
}

say('[6/6] 等结论')
const outcome = await Promise.race([
  answer,
  new Promise((r) => setTimeout(() => r('<超时>'), 120000)),
])
say(`       结论：${outcome}`)

// 结论落地后按钮应作废
const after = await fetch(allowHref)
say(`       结论落地后再开旧按钮 → ${after.status}（预期 410）`)

await answerer.stop()
await buttons.close()

const ok = outcome === 'allowed-once' && after.status === 410
say(ok
  ? '\n全链路通过：邮件里的复制按钮 → 复制文字 → 回信 → 结论 → 按钮作废。'
  : '\n全链路未通过。')
process.exit(ok ? 0 : 3)
