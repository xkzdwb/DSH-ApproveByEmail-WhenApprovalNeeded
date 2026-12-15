// 离线回归：不联网、不登录，用假 SMTP / 假 IMAP 把整条链路跑一遍。
// 跑法：node test/run-tests.mjs（退出码 0 = 全过）
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startFakeSmtp, startFakeImap } from './servers.mjs'
import { buildMail, splitMessage, parseHeaders, parseMessage, encodeHeader, decodeWords, decodeTransfer, htmlToText, extractNewText, contentTypeFor, splitMultipart } from '../src/mime.mjs'
import { newToken, extractTokens } from '../src/token.mjs'
import { screenHeaders, readDecision } from '../src/decision.mjs'
import { readSettings } from '../src/config.mjs'
import { sendMail } from '../src/mail-smtp.mjs'
import { MailboxWatcher } from '../src/mail-imap.mjs'
import { createAnswerer } from '../src/answerer.mjs'
import { buildQuestionMail, interpretAnswer } from '../src/questions.mjs'
import { eventsForTurn, collectTurnReport, fallbackTitle, startedAtOf, describeEndReason, buildTaskEndMail, createTaskEndNotifier, pickEmbeddableDeliverables, loadAttachments, MAX_EMBEDDED_ATTACHMENTS } from '../src/task-end.mjs'
import { createMailCommander } from '../src/followup.mjs'
import { screenCommandHeaders } from '../src/decision.mjs'
import { appendAudit } from '../src/audit.mjs'

const ADDRESS = 'sender@example.com'
let pass = 0
let fail = 0

function check(name, fn) {
  try {
    fn()
    pass += 1
    console.log(`  ok   ${name}`)
  } catch (error) {
    fail += 1
    console.log(`  FAIL ${name}\n       ${error?.message ?? error}`)
  }
}

async function checkAsync(name, fn) {
  try {
    await fn()
    pass += 1
    console.log(`  ok   ${name}`)
  } catch (error) {
    fail += 1
    console.log(`  FAIL ${name}\n       ${error?.message ?? error}`)
  }
}

function group(title) {
  console.log(`\n${title}`)
}

/** 等一个条件成立（测试里用来避免魔法 sleep）。 */
async function waitFor(predicate, { timeoutMs = 5000, stepMs = 20, what = '条件' } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, stepMs))
  }
  throw new Error(`等待${what}超时（${timeoutMs}ms）`)
}

/** 造一封「回复」邮件：正文新写一句，后面跟着引用原文（两个示例都在里面，专门用来踩坑）。 */
function replyMessage({ uid, token, decision, from = ADDRESS, prefix = '[DSH 审批]', quote = true, plainSubject = false }) {
  const quoted = quote
    ? ['', `在 2026年11月5日 15:40，DSH 审批 <${ADDRESS}> 写道：`, `> 批准：回复正文写「同意 #${token}」`, `> 拒绝：回复正文写「拒绝 #${token}」`].join('\n')
    : ''
  const body = `${decision} #${token}\n${quoted}\n`
  const subject = `${plainSubject ? decision : 'Re:'} ${prefix} #${token} 需要你批准：bash`
  const header = [
    `From: DSH Approval <${from}>`,
    `To: <${ADDRESS}>`,
    `Subject: ${encodeHeader(subject)}`,
    `Message-ID: <reply-${uid}@163.com>`,
    `In-Reply-To: <notify-${token}@163.com>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
  ].join('\r\n')
  return { uid, header, body: Buffer.from(body, 'utf8').toString('base64') }
}

// ---------------------------------------------------------------- MIME

group('MIME 编解码')
check('纯 ASCII 主题不做编码', () => {
  assert.equal(encodeHeader('hello'), 'hello')
})
check('中文主题编码后能解回原文', () => {
  const original = '需要你批准：#a1b2c3d4'
  const encoded = encodeHeader(original)
  assert.match(encoded, /^=\?UTF-8\?B\?/)
  assert.equal(decodeWords(encoded), original)
})
check('RFC2047 的 Q 编码也能解', () => {
  assert.equal(decodeWords('=?utf-8?Q?=E5=90=8C=E6=84=8F?='), '同意')
})
check('裸 8bit 中文头（老客户端/8BITMIME）按 UTF-8 解', () => {
  const rawHeader = Buffer.from('DSH 审批 <a@b.com>', 'utf8').toString('latin1')
  assert.equal(decodeWords(rawHeader), 'DSH 审批 <a@b.com>')
})
check('quoted-printable 还原成字节', () => {
  assert.equal(decodeTransfer('=E5=90=8C=E6=84=8F', 'quoted-printable').toString('utf8'), '同意')
})
check('buildMail → 拆分 → 解析，中文不丢', () => {
  const mail = buildMail({
    from: ADDRESS, fromName: 'DSH 审批', to: ADDRESS,
    subject: '[DSH 审批] #deadbeef 需要你批准：bash',
    text: '正文：同意 #deadbeef', messageId: '<x@163.com>',
  })
  const { headerText, body } = splitMessage(mail)
  const headers = parseHeaders(headerText)
  assert.equal(headers.decoded('subject'), '[DSH 审批] #deadbeef 需要你批准：bash')
  assert.equal(headers.get('message-id'), '<x@163.com>')
  assert.match(parseMessage(headerText, body), /同意 #deadbeef/)
})
check('HTML 转纯文本', () => {
  assert.match(htmlToText('<p>同意&nbsp;#abc</p><br><div>拒绝</div>'), /同意 #abc/)
})
check('extractNewText 砍掉引用原文（在…写道）', () => {
  const text = `同意 #abc123\n\n在 2026年11月5日，DSH 写道：\n> 批准：写「同意 #abc123」\n> 拒绝：写「拒绝 #abc123」`
  assert.equal(extractNewText(text), '同意 #abc123')
})
check('extractNewText 砍掉「发件人：」式引用', () => {
  const text = '拒绝 #abc123\n\n发件人：DSH\n批准：写「同意 #abc123」'
  assert.equal(extractNewText(text), '拒绝 #abc123')
})
check('相邻 RFC2047 编码词之间的空白要丢掉（163 实测会把长主题切两段）', () => {
  const half1 = encodeHeader('回复：[DSH 审批] #40c10f')
  const half2 = encodeHeader('69 需要你批准： probe-mail')
  assert.equal(decodeWords(`${half1} ${half2}`), '回复：[DSH 审批] #40c10f69 需要你批准： probe-mail')
})
check('编码词与后面的地址之间那个空格必须留着', () => {
  assert.equal(decodeWords(`${encodeHeader('审批人')} <owner@example.com>`), '审批人 <owner@example.com>')
})
check('extractNewText 砍掉 163 的「---- 回复的原邮件 ----」+ 管道表格', () => {
  const text = [
    '拒绝 #40c10f69',
    '',
    '---- 回复的原邮件 ----',
    '| 发件人 | DSH 审批<sender@example.com> |',
    '| 主题 | [DSH 审批] #40c10f69 需要你批准：probe-mail |',
    '',
    '批准 → 正文写「同意 #40c10f69」',
    '拒绝 → 正文写「拒绝 #40c10f69」',
  ].join('\n')
  assert.equal(extractNewText(text), '拒绝 #40c10f69')
})

// ---------------------------------------------------------------- 令牌

group('MIME：附件')
check('不带附件时仍是 multipart/alternative（旧形态逐字节不变）', () => {
  const raw = buildMail({ from: ADDRESS, to: ADDRESS, subject: 's', text: '正文', html: '<p>正文</p>', messageId: '<m@x>', date: new Date(0) })
  const { headerText } = splitMessage(raw)
  assert.match(parseHeaders(headerText).get('content-type'), /multipart\/alternative/)
  assert.equal(raw.includes('Content-Disposition'), false)
})
check('带附件时外套 multipart/mixed，附件字节可完整解回，正文解析不受干扰', () => {
  const payload = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0x10])
  const raw = buildMail({
    from: ADDRESS, to: ADDRESS, subject: 's', text: '正文', html: '<p>正文</p>', messageId: '<m@x>', date: new Date(0),
    attachments: [{ name: '报告.pdf', contentType: 'application/pdf', content: payload }],
  })
  const top = splitMessage(raw)
  const topHeaders = parseHeaders(top.headerText)
  const contentType = topHeaders.get('content-type')
  assert.match(contentType, /multipart\/mixed/)
  const boundary = /boundary="([^"]+)"/.exec(contentType)[1]
  const parts = splitMultipart(top.body, boundary)
  assert.equal(parts.length, 2)
  const attachHeaders = parseHeaders(parts[1].headerText)
  assert.equal(attachHeaders.get('content-type').split(';')[0].trim(), 'application/pdf')
  assert.match(attachHeaders.get('content-disposition'), /attachment/)
  assert.match(attachHeaders.get('content-disposition'), /filename\*=/, '中文文件名要有 RFC5987 的 filename*')
  const decoded = decodeTransfer(parts[1].body, attachHeaders.get('content-transfer-encoding'))
  assert.ok(decoded.equals(payload), 'base64 解回后字节要一致')
  assert.equal(parseMessage(top.headerText, top.body), '正文')
})
check('附件文件名是纯 ASCII 时不写 filename*', () => {
  const raw = buildMail({ from: ADDRESS, to: ADDRESS, subject: 's', text: 't', messageId: '<m@x>', attachments: [{ name: 'report.pdf', contentType: 'application/pdf', content: Buffer.from('x') }] })
  assert.match(raw, /filename="report\.pdf"/)
  assert.equal(raw.includes('filename*'), false)
})
check('contentTypeFor 猜常见类型，认不出给 octet-stream', () => {
  assert.equal(contentTypeFor('周报.docx'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
  assert.equal(contentTypeFor('数据.xlsx'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  assert.equal(contentTypeFor('说明.另一个'), 'application/octet-stream')
  assert.equal(contentTypeFor('无后缀'), 'application/octet-stream')
})

group('令牌')
check('令牌是 8 位小写十六进制', () => {
  assert.match(newToken(), /^[0-9a-f]{8}$/)
})
check('抽取令牌并去重、保序', () => {
  assert.deepEqual(extractTokens('#aaaa1111 和 #bbbb2222 再 #aaaa1111'), ['aaaa1111', 'bbbb2222'])
})

// ---------------------------------------------------------------- 判定

group('回复判定')
const goodHeader = replyMessage({ uid: 1, token: 'aaaa1111', decision: '同意' }).header
check('自己发的通知不算回复（X-DSH-Approval: notify）', () => {
  const own = `From: ${ADDRESS}\r\nSubject: =?UTF-8?B?${Buffer.from('[DSH 审批] #aaaa1111 需要你批准：bash', 'utf8').toString('base64')}?=\r\nX-DSH-Approval: notify\r\n\r\n`
  assert.equal(screenHeaders(own, { address: ADDRESS }), null)
})
check('发件人不对直接丢', () => {
  assert.equal(screenHeaders(goodHeader.replace(ADDRESS, 'someone@example.com'), { address: ADDRESS }), null)
})
check('不是回复（没有 In-Reply-To、主题也没 Re:）直接丢', () => {
  const notReply = `From: ${ADDRESS}\r\nSubject: 随便聊聊\r\n\r\n`
  assert.equal(screenHeaders(notReply, { address: ADDRESS }), null)
})
check('正常回复能过第一道筛子', () => {
  const envelope = screenHeaders(goodHeader, { address: ADDRESS })
  assert.equal(envelope.from, ADDRESS)
  assert.match(envelope.subject, /#aaaa1111/)
})
check('同意 → allow', () => {
  const message = replyMessage({ uid: 2, token: 'aaaa1111', decision: '同意' })
  const result = readDecision({ headerText: message.header, bodyText: message.body, tokens: ['aaaa1111'] })
  assert.equal(result.token, 'aaaa1111')
  assert.equal(result.decision, 'allow')
})
check('拒绝 → deny', () => {
  const message = replyMessage({ uid: 3, token: 'bbbb2222', decision: '拒绝' })
  const result = readDecision({ headerText: message.header, bodyText: message.body, tokens: ['bbbb2222'] })
  assert.equal(result.decision, 'deny')
})
check('「不同意」判成拒绝（不会被「同意」二字骗过去）', () => {
  const message = replyMessage({ uid: 4, token: 'cccc3333', decision: '不同意' })
  const result = readDecision({ headerText: message.header, bodyText: message.body, tokens: ['cccc3333'] })
  assert.equal(result.decision, 'deny')
})
check('只有引用原文（没新写内容）→ 不判定', () => {
  const message = replyMessage({ uid: 5, token: 'dddd4444', decision: '' , quote: true })
  const result = readDecision({ headerText: message.header, bodyText: message.body, tokens: ['dddd4444'] })
  assert.equal(result.decision, null)
})
check('令牌不在待办里 → 不判定', () => {
  const message = replyMessage({ uid: 6, token: 'eeee5555', decision: '同意' })
  const result = readDecision({ headerText: message.header, bodyText: message.body, tokens: ['ffff6666'] })
  assert.equal(result.token, null)
})
check('正文空着、只在主题里写了结论 → 认主题', () => {
  const message = replyMessage({ uid: 7, token: 'aaaa8888', decision: '同意', plainSubject: true, quote: false })
  const result = readDecision({ headerText: message.header, bodyText: message.body, tokens: ['aaaa8888'] })
  assert.equal(result.decision, 'allow')
})
check('通知模板里的「需要你批准」不会被当成你的意思', () => {
  const token = 'bbbb9999'
  // 正文与主题都只有模板措辞，用户其实什么都没说。
  const header = `From: ${ADDRESS}\r\nSubject: ${encodeHeader(`Re: [DSH 审批] #${token} 需要你批准：bash`)}\r\nIn-Reply-To: <x@163.com>\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n`
  const body = Buffer.from('（已收到）\n', 'utf8').toString('base64')
  const result = readDecision({ headerText: header, bodyText: body, tokens: [token] })
  assert.equal(result.decision, null)
})
check('正文里同时出现同意与拒绝 → 不判定（等你重发）', () => {
  const token = 'abcd7777'
  const header = `From: ${ADDRESS}\r\nSubject: ${encodeHeader(`Re: #${token}`)}\r\nIn-Reply-To: <x@163.com>\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n`
  const body = Buffer.from(`同意 #${token}\n不过也可以拒绝 #${token}\n`, 'utf8').toString('base64')
  const result = readDecision({ headerText: header, bodyText: body, tokens: [token] })
  assert.equal(result.decision, null)
  assert.match(result.note, /既有同意也有拒绝/)
})

// ---------------------------------------------------------------- 真实 163 回复格式（照抄 2026-11-05 收到的真邮件）

/** 拼一封与 163 实测完全同形的回复：中文发件人名（裸 8bit）、主题被切成两个编码词、
 *  「回复：」前缀、multipart/alternative、引用区是「---- 回复的原邮件 ----」+ 管道表格。 */
function real163Reply({ token, decision, uid = 900 }) {
  const subjectHalf1 = `回复：[DSH 审批] #${token.slice(0, 6)}`
  const subjectHalf2 = `${token.slice(6)} 需要你批准： probe-mail`
  const template = [
    'DSH 需要你批准一次操作。',
    '',
    `令牌：#${token}`,
    '',
    '| 工具 | probe-mail |',
    '| 原因 | 连通性测试（不是真的审批请求） |',
    '',
    '直接回复本邮件即可决定：',
    '',
    `批准 → 正文写「同意 #${token}」`,
    `拒绝 → 正文写「拒绝 #${token}」`,
  ].join('\n')
  const plain = [
    `${decision} #${token}`,
    '',
    '---- 回复的原邮件 ----',
    '| 发件人 | DSH 审批<sender@example.com> |',
    `| 主题 | [DSH 审批] #${token} 需要你批准：probe-mail |`,
    '',
    template,
  ].join('\n')
  const boundary = '----=_Part_2784412_721491841.1793865483897'
  const header = [
    `From: ${Buffer.from('审批人（Approver）', 'utf8').toString('latin1')} <owner@example.com>`,
    'To: sender <sender@example.com>',
    `Subject: ${encodeHeader(subjectHalf1)} ${encodeHeader(subjectHalf2)}`,
    `Message-ID: <reply-${uid}@163.com>`,
    `In-Reply-To: <dsh-approval-abc@163.com>`,
    `References: <dsh-approval-abc@163.com>`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative;  boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="utf-8"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(plain, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n'),
    `--${boundary}`,
    'Content-Type: text/html; charset="utf-8"',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    `<div>${decision} #${token}</div>`,
    `--${boundary}--`,
    '',
  ].join('\r\n')
  // 与 IMAP 一致：header 段与 body 段是分开取回来的。
  const { headerText, body: bodyText } = splitMessage(header)
  return { uid, headerText, bodyText }
}

group('真实 163 回复格式（照抄实测邮件）')
check('主题被切成两个编码词时，令牌仍能完整取出', () => {
  const message = real163Reply({ token: '40c10f69', decision: '同意' })
  const envelope = screenHeaders(message.headerText, { address: 'sender@example.com', allowFrom: ['owner@example.com'] })
  assert.equal(envelope.from, 'owner@example.com')
  assert.match(envelope.subject, /#40c10f69/, '主题里的令牌必须完整，不能被空格切开')
  assert.match(envelope.subject, /^回复：/, '「回复：」前缀要认得出这是回复')
})
check('同意 → allow（引用区里的模板不能被算作你的意思）', () => {
  const message = real163Reply({ token: '40c10f69', decision: '同意' })
  const result = readDecision({ headerText: message.headerText, bodyText: message.bodyText, tokens: ['40c10f69'] })
  assert.equal(result.token, '40c10f69')
  assert.equal(result.decision, 'allow')
})
check('拒绝 → deny（这是之前会被引用区里的「同意」污染成歧义的场景）', () => {
  const message = real163Reply({ token: '40c10f69', decision: '拒绝' })
  const result = readDecision({ headerText: message.headerText, bodyText: message.bodyText, tokens: ['40c10f69'] })
  assert.equal(result.decision, 'deny', `实测格式下拒绝必须判成 deny，实际 note=${result.note}`)
})

group('配置')
check('缺授权码要报错', () => {
  assert.throws(() => readSettings({ address: ADDRESS }), /授权码/)
})
check('地址不合法要报错', () => {
  assert.throws(() => readSettings({ address: 'not-an-address', authCode: 'x' }), /邮箱地址/)
})
check('163 默认值正确', () => {
  const settings = readSettings({ address: ADDRESS, authCode: 'x' })
  assert.equal(settings.smtp.host, 'smtp.163.com')
  assert.equal(settings.smtp.port, 465)
  assert.equal(settings.imap.host, 'imap.163.com')
  assert.equal(settings.imap.port, 993)
  assert.equal(settings.waitMs, 0)
})

// ---------------------------------------------------------------- 联调（假服务器）

const scratch = mkdtempSync(join(tmpdir(), 'dsh-approval-'))

await checkAsync('SMTP：整封邮件发得出去，主题/自定义头/正文都对', async () => {
  const smtp = await startFakeSmtp()
  try {
    const token = 'aa11bb22'
    const mail = buildMail({
      from: ADDRESS, fromName: 'DSH 审批', to: ADDRESS,
      subject: `[DSH 审批] #${token} 需要你批准：bash`,
      text: `批准：回复正文写「同意 #${token}」`,
      messageId: '<notify-1@163.com>',
      extraHeaders: { 'X-DSH-Approval': 'notify' },
    })
    await sendMail({
      host: '127.0.0.1', port: smtp.port, secure: false,
      user: ADDRESS, pass: 'auth-code', from: ADDRESS, fromName: 'DSH 审批', to: ADDRESS,
      subject: `[DSH 审批] #${token} 需要你批准：bash`,
      text: `批准：回复正文写「同意 #${token}」`,
      messageId: '<notify-1@163.com>',
      extraHeaders: { 'X-DSH-Approval': 'notify' },
    })
    assert.equal(smtp.messages.length, 1, '服务端应收到 1 封')
    assert.ok(smtp.commands.some((line) => /^AUTH LOGIN/i.test(line)), '应走 AUTH LOGIN')
    const { headerText, body } = splitMessage(smtp.messages[0])
    const headers = parseHeaders(headerText)
    assert.equal(headers.get('x-dsh-approval'), 'notify')
    assert.equal(headers.decoded('subject'), `[DSH 审批] #${token} 需要你批准：bash`)
    assert.match(parseMessage(headerText, body), new RegExp(`同意 #${token}`))
    assert.ok(mail.length > 0)
  } finally {
    await smtp.close()
  }
})

await checkAsync('IMAP：只认水位线之后的新邮件，无关邮件只读 header', async () => {
  const imap = await startFakeImap({ uidNext: 100 })
  imap.push(replyMessage({ uid: 100, token: 'aa11bb22', decision: '同意' }))
  imap.push({
    uid: 101,
    header: 'From: someone@example.com\r\nSubject: 广告\r\n\r\n',
    body: Buffer.from('买点什么', 'utf8').toString('base64'),
  })
  const watcher = new MailboxWatcher({ host: '127.0.0.1', port: imap.port, secure: false, user: ADDRESS, authCode: 'x', mailbox: 'INBOX', log: () => {} })
  try {
    const first = await watcher.poll({ filter: (headerText) => screenHeaders(headerText, { address: ADDRESS }) !== null })
    assert.equal(first.length, 1, '只有那封回复该被返回')
    assert.equal(first[0].uid, 100)
    assert.match(first[0].headerText, /In-Reply-To/)
    assert.equal(watcher.lastUid, 101, '水位线要推进到 101，避免下一轮重扫')
    const second = await watcher.poll()
    assert.equal(second.length, 0, '没有新邮件时不该重复返回')
    assert.ok(imap.seen.some((line) => /^ID \(/i.test(line)), '163 要求的 ID 命令必须发出去')
  } finally {
    await watcher.close()
    await imap.close()
  }
})

await checkAsync('IMAP：服务端不给 UIDNEXT（163 实测如此）时，水位线取现有最大 UID', async () => {
  const imap = await startFakeImap({
    uidNext: 100,
    omitUidNext: true, // SELECT 与 STATUS 都不给 UIDNEXT，只能 UID SEARCH ALL
    messages: [
      { uid: 100, header: 'From: old@example.com\r\nSubject: 旧邮件\r\n\r\n', body: '' },
      { uid: 101, header: 'From: old@example.com\r\nSubject: 旧邮件2\r\n\r\n', body: '' },
    ],
  })
  const watcher = new MailboxWatcher({ host: '127.0.0.1', port: imap.port, secure: false, user: ADDRESS, authCode: 'x', mailbox: 'INBOX', log: () => {} })
  try {
    const before = await watcher.poll()
    assert.equal(before.length, 0, '历史邮件不该被当成新邮件')
    assert.equal(watcher.lastUid, 101, '水位线应等于现有最大 UID')
    imap.push(replyMessage({ uid: 102, token: 'aa11cc22', decision: '同意' }))
    const after = await watcher.poll({ filter: (headerText) => screenHeaders(headerText, { address: ADDRESS }) !== null })
    assert.equal(after.length, 1)
    assert.equal(after[0].uid, 102, '只该返回新到的那一封')
  } finally {
    await watcher.close()
    await imap.close()
  }
})

await checkAsync('端到端：邮件回复先到 → allowed-once', async () => {
  const smtp = await startFakeSmtp()
  const imap = await startFakeImap({ uidNext: 100 })
  const settings = readSettings({
    address: ADDRESS, authCode: 'x',
    smtp: { host: '127.0.0.1', port: smtp.port, secure: false },
    imap: { host: '127.0.0.1', port: imap.port, secure: false },
    pollIntervalMs: 30,
    // 这些用例验证的是「邮件通道」本身，不该被桌面优先的 30 秒窗口拖住。
    desktopFirstMs: 0,
    auditFile: join(scratch, 'audit.jsonl'),
  })
  const answerer = createAnswerer({
    settings,
    deps: { sendMail, createWatcher: (options) => new MailboxWatcher(options), log: () => {}, auditFile: join(scratch, 'audit.jsonl') },
  })
  try {
    const answer = answerer.handle(
      { toolName: 'bash', reason: 'grantWrite(C:\\tmp)', callId: 'call_1', agent: { id: 'agent_1', session: { id: 'session_1' } } },
      () => new Promise(() => {}), // 界面那条路永远不回：只能靠邮件
    )
    await waitFor(() => smtp.messages.length === 1, { what: '通知邮件发出' })
    const { headerText } = splitMessage(smtp.messages[0])
    const token = extractTokens(parseHeaders(headerText).decoded('subject'))[0]
    assert.match(token, /^[0-9a-f]{8}$/)
    imap.push(replyMessage({ uid: 100, token, decision: '同意' }))
    const outcome = await Promise.race([
      answer,
      new Promise((resolve) => setTimeout(() => resolve('TIMEOUT'), 6000)),
    ])
    assert.equal(outcome, 'allowed-once')
    assert.equal(answerer.pendingCount(), 0, '结论落地后待办要清空')
    const auditFile = join(scratch, 'audit.jsonl')
    await waitFor(
      () => existsSync(auditFile) && readFileSync(auditFile, 'utf8').includes('"kind":"decided"'),
      { what: '审计里出现 decided 记录' },
    )
  } finally {
    await answerer.stop()
    await smtp.close()
    await imap.close()
  }
})

await checkAsync('端到端：界面先点 → 界面结论说了算，待办清空', async () => {
  const smtp = await startFakeSmtp()
  const imap = await startFakeImap({ uidNext: 100 })
  const settings = readSettings({
    address: ADDRESS, authCode: 'x',
    smtp: { host: '127.0.0.1', port: smtp.port, secure: false },
    imap: { host: '127.0.0.1', port: imap.port, secure: false },
    pollIntervalMs: 30,
    // 并行抢答要显式打开界面卡（默认关，因为审批卡关不掉）
    showApprovalCard: true,
    desktopFirstMs: 0,
    auditFile: join(scratch, 'audit2.jsonl'),
  })
  const answerer = createAnswerer({
    settings,
    deps: { sendMail, createWatcher: (options) => new MailboxWatcher(options), log: () => {}, auditFile: join(scratch, 'audit2.jsonl') },
  })
  try {
    const outcome = await answerer.handle(
      { toolName: 'bash', reason: '测试', agent: { id: 'a', session: { id: 's' } } },
      () => Promise.resolve('rejected'),
    )
    assert.equal(outcome, 'rejected')
    assert.equal(answerer.pendingCount(), 0)
  } finally {
    await answerer.stop()
    await smtp.close()
    await imap.close()
  }
})

await checkAsync('邮件发不出去时不能误放行：结论仍来自界面', async () => {
  const settings = readSettings({
    address: ADDRESS, authCode: 'x',
    smtp: { host: '127.0.0.1', port: 1, secure: false },   // 打不通的端口
    imap: { host: '127.0.0.1', port: 1, secure: false },
    pollIntervalMs: 30,
    desktopFirstMs: 0,
    auditFile: join(scratch, 'audit3.jsonl'),
  })
  const answerer = createAnswerer({
    settings,
    deps: { sendMail, createWatcher: (options) => new MailboxWatcher(options), log: () => {}, auditFile: join(scratch, 'audit3.jsonl') },
  })
  try {
    const outcome = await Promise.race([
      answerer.handle({ toolName: 'bash', agent: { session: { id: 's' } } }, () => Promise.resolve('allowed-once')),
      new Promise((resolve) => setTimeout(() => resolve('TIMEOUT'), 6000)),
    ])
    assert.equal(outcome, 'allowed-once')
  } finally {
    await answerer.stop()
  }
})

await checkAsync('仅通知模式：只发信，不参与放行', async () => {
  const smtp = await startFakeSmtp()
  const settings = readSettings({
    address: ADDRESS, authCode: 'x',
    smtp: { host: '127.0.0.1', port: smtp.port, secure: false },
    imap: { host: '127.0.0.1', port: 1, secure: false },
    notifyOnly: true,
    auditFile: join(scratch, 'audit4.jsonl'),
  })
  const answerer = createAnswerer({
    settings,
    deps: { sendMail, createWatcher: (options) => new MailboxWatcher(options), log: () => {}, auditFile: join(scratch, 'audit4.jsonl') },
  })
  try {
    const outcome = await answerer.handle({ toolName: 'bash', agent: { session: { id: 's' } } }, () => Promise.resolve('rejected'))
    assert.equal(outcome, 'rejected')
    await waitFor(() => smtp.messages.length === 1, { what: '通知邮件发出' })
    assert.equal(answerer.pendingCount(), 0)
  } finally {
    await answerer.stop()
    await smtp.close()
  }
})

// ---------------------------------------------------------------- 提问（user-questions）

/** 造一封「回答提问」的回复邮件，带上 163 那种引用区（引用里含选项清单，专门用来验证隔离）。 */
function questionReply({ uid = 900, token, body }) {
  const subject = `回复：[DSH 提问] #${token} 需要你选择：方案`
  const quoted = [
    '',
    '---- 回复的原邮件 ----',
    '| 发件人 | DSH 审批<sender@example.com> |',
    `| 主题 | [DSH 提问] #${token} 需要你选择：方案 |`,
    '',
    '【问题 1】方案',
    '  1) A 方案 — 改动小',
    '  2) B 方案 — 更彻底',
    '【怎么回】1. 2 = 第 1 题选第 2 个选项',
  ].join('\n')
  const header = [
    'From: 审批人 <approver@example.com>',
    'To: sender@example.com',
    `Subject: ${encodeHeader(subject)}`,
    `Message-ID: <qreply-${uid}@example.com>`,
    'In-Reply-To: <dsh-questions-abc@example.com>',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
  ].join('\r\n')
  const full = `${header}\r\n${Buffer.from(`${body}\n${quoted}\n`, 'utf8').toString('base64')}`
  const { headerText, body: bodyText } = splitMessage(full)
  // 假 IMAP 服务端要 header/body；解析函数要 headerText/bodyText。两个都给。
  return { uid, header: headerText, body: bodyText, headerText, bodyText }
}

group('提问：邮件渲染与回复解析')
const QUESTION_REQUEST = {
  questions: [
    { id: 'q1', header: '方案', question: '用哪个方案？', options: [{ label: 'A 方案', description: '改动小' }, { label: 'B 方案', description: '更彻底' }] },
    { id: 'q2', question: '要不要顺便补测试？', options: [{ label: '要' }, { label: '不要' }] },
  ],
}

check('提问邮件里能看到题号、选项与「怎么回」', () => {
  const { subject, text } = buildQuestionMail({ settings: readSettings({ address: ADDRESS, authCode: 'x' }), token: 'abcd1234', request: QUESTION_REQUEST })
  assert.match(subject, /\[DSH 提问\] #abcd1234/)
  assert.match(text, /【问题 1】方案/)
  assert.match(text, /1\) A 方案 — 改动小/)
  assert.match(text, /2\) B 方案/)
  assert.match(text, /1\. 2/)
})
check('提问邮件带上会话名与会话最初开始时间', () => {
  const { text, html } = buildQuestionMail({
    settings: readSettings({ address: ADDRESS, authCode: 'x' }),
    token: 'abcd1234',
    request: QUESTION_REQUEST,
    session: { title: '写周报', startedAt: new Date('2026-12-01T15:39:39Z') },
  })
  assert.ok(text.includes('会话名称：写周报（最初开始时间：2026/12/01 23:39:39）'), `纯文本里要有会话名称：\n${text}`)
  assert.ok(html.includes('写周报（最初开始时间：2026/12/01 23:39:39）'), 'HTML 里也要有')
  assert.ok(text.indexOf('会话名称：') < text.indexOf('会话：'), '纯文本里会话名称要在会话编码前')
  assert.ok(html.indexOf('会话名称') < html.indexOf('会话：'), 'HTML 里会话名称要在会话编码前')
})
check('按题号+选项号作答', () => {
  const message = questionReply({ uid: 1, token: 'abcd1234', body: '1. 2\n2. 1' })
  const result = interpretAnswer({ ...message, tokens: ['abcd1234'], request: QUESTION_REQUEST })
  assert.deepEqual(result.value, { answers: [{ id: 'q1', selected: ['B 方案'] }, { id: 'q2', selected: ['要'] }] })
})
check('直接写选项原文也认', () => {
  const message = questionReply({ uid: 2, token: 'abcd1234', body: '1. A 方案\n2. 不要' })
  const result = interpretAnswer({ ...message, tokens: ['abcd1234'], request: QUESTION_REQUEST })
  assert.deepEqual(result.value.answers[0].selected, ['A 方案'])
  assert.deepEqual(result.value.answers[1].selected, ['不要'])
})
check('自定义答案走 custom', () => {
  const message = questionReply({ uid: 3, token: 'abcd1234', body: '1. 自定义：两个方案折中，先 A 后 B\n2. 要' })
  const result = interpretAnswer({ ...message, tokens: ['abcd1234'], request: QUESTION_REQUEST })
  assert.deepEqual(result.value.answers[0], { id: 'q1', selected: [], custom: '两个方案折中，先 A 后 B' })
})
check('没写的那题记为跳过（selected 为空）', () => {
  const message = questionReply({ uid: 4, token: 'abcd1234', body: '2. 要' })
  const result = interpretAnswer({ ...message, tokens: ['abcd1234'], request: QUESTION_REQUEST })
  assert.deepEqual(result.value.answers[0], { id: 'q1', selected: [] })
  assert.deepEqual(result.value.answers[1], { id: 'q2', selected: ['要'] })
})
check('只有一道题时可以直接回选项号', () => {
  const request = { questions: [{ id: 'only', question: '继续吗？', options: [{ label: '继续' }, { label: '停下' }] }] }
  const message = questionReply({ uid: 5, token: 'abcd1234', body: '2' })
  const result = interpretAnswer({ ...message, tokens: ['abcd1234'], request })
  assert.deepEqual(result.value, { answers: [{ id: 'only', selected: ['停下'] }] })
})
check('多选保留多个标签', () => {
  const request = { questions: [{ id: 'm', question: '要做哪些？', multiSelect: true, options: [{ label: '文档' }, { label: '测试' }, { label: '打包' }] }] }
  const message = questionReply({ uid: 6, token: 'abcd1234', body: '1. 文档, 打包' })
  const result = interpretAnswer({ ...message, tokens: ['abcd1234'], request })
  assert.deepEqual(result.value, { answers: [{ id: 'm', selected: ['文档', '打包'] }] })
})
check('两题只回两个纯数字（一行一题）→ 按题目顺序对应', () => {
  // 这是真机上收到过的原样回复：正文就是「1」换行「1」，没有题号也没有分隔符。
  const message = questionReply({ uid: 9, token: 'abcd1234', body: '1\n1' })
  const result = interpretAnswer({ ...message, tokens: ['abcd1234'], request: QUESTION_REQUEST })
  assert.deepEqual(result.value, { answers: [{ id: 'q1', selected: ['A 方案'] }, { id: 'q2', selected: ['要'] }] })
})
check('两题一行一个选项原文（不带题号）也认', () => {
  const message = questionReply({ uid: 10, token: 'abcd1234', body: 'B 方案\n不要' })
  const result = interpretAnswer({ ...message, tokens: ['abcd1234'], request: QUESTION_REQUEST })
  assert.deepEqual(result.value.answers[0].selected, ['B 方案'])
  assert.deepEqual(result.value.answers[1].selected, ['不要'])
})
check('行数与题数对不上时不当成逐行作答（宁可继续等）', () => {
  const message = questionReply({ uid: 11, token: 'abcd1234', body: '好的' })
  const result = interpretAnswer({ ...message, tokens: ['abcd1234'], request: QUESTION_REQUEST })
  assert.equal(result.value, null)
})
check('答非所问 → 不判定（继续等）', () => {
  const message = questionReply({ uid: 7, token: 'abcd1234', body: '（我先看看）' })
  const result = interpretAnswer({ ...message, tokens: ['abcd1234'], request: QUESTION_REQUEST })
  assert.equal(result.value, null)
})
check('令牌对不上 → 不判定', () => {
  const message = questionReply({ uid: 8, token: 'ffff9999', body: '1. 1' })
  const result = interpretAnswer({ ...message, tokens: ['abcd1234'], request: QUESTION_REQUEST })
  assert.equal(result.token, null)
})

await checkAsync('端到端：提问用邮件答完 → 返回完整答案批次', async () => {
  const smtp = await startFakeSmtp()
  const imap = await startFakeImap({ uidNext: 100 })
  const settings = readSettings({
    address: ADDRESS, authCode: 'x',
    allowFrom: ['approver@example.com'],
    smtp: { host: '127.0.0.1', port: smtp.port, secure: false },
    imap: { host: '127.0.0.1', port: imap.port, secure: false },
    pollIntervalMs: 30,
    desktopFirstMs: 0,
    auditFile: join(scratch, 'audit-q.jsonl'),
  })
  const answerer = createAnswerer({
    settings,
    deps: { sendMail, createWatcher: (options) => new MailboxWatcher(options), log: () => {}, auditFile: join(scratch, 'audit-q.jsonl') },
    kind: 'question',
  })
  try {
    const answer = answerer.handle(
      { ...QUESTION_REQUEST, agent: { id: 'a', session: { id: 's' } } },
      () => new Promise(() => {}), // 界面那条路不回，只能靠邮件
    )
    await waitFor(() => smtp.messages.length === 1, { what: '提问邮件发出' })
    const { headerText } = splitMessage(smtp.messages[0])
    const token = extractTokens(parseHeaders(headerText).decoded('subject'))[0]
    imap.push(questionReply({ uid: 100, token, body: '1. 2\n2. 1' }))
    const result = await Promise.race([answer, new Promise((resolve) => setTimeout(() => resolve('TIMEOUT'), 6000))])
    assert.notEqual(result, 'TIMEOUT', '不该超时')
    assert.deepEqual(result, { answers: [{ id: 'q1', selected: ['B 方案'] }, { id: 'q2', selected: ['要'] }] })
  } finally {
    await answerer.stop()
    await smtp.close()
    await imap.close()
  }
})

await checkAsync('审批默认不弹界面卡（避免邮件批完留下关不掉的卡）', async () => {
  const smtp = await startFakeSmtp()
  const settings = readSettings({
    address: ADDRESS, authCode: 'x',
    smtp: { host: '127.0.0.1', port: smtp.port, secure: false },
    imap: { host: '127.0.0.1', port: 1, secure: false },
    pollIntervalMs: 30,
    desktopFirstMs: 0,   // 纯邮件模式：不交给界面
    auditFile: join(scratch, 'audit-nocard.jsonl'),
  })
  assert.equal(settings.showApprovalCard, false, '默认必须是不弹卡')
  const answerer = createAnswerer({
    settings,
    deps: { sendMail, createWatcher: (options) => new MailboxWatcher(options), log: () => {}, auditFile: join(scratch, 'audit-nocard.jsonl') },
  })
  let uiCalled = false
  try {
    // 发信成功 → 界面那条路一次都不该被调用；这里让邮件永远不回，只观察 ui 有没有被碰
    void answerer.handle({ toolName: 'bash', agent: { session: { id: 's' } } }, () => { uiCalled = true; return new Promise(() => {}) })
      .catch(() => {}) // 卸载时会被 reject：这是 fail-closed 的正常行为
    await waitFor(() => smtp.messages.length === 1, { what: '通知邮件发出' })
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(uiCalled, false, '默认模式下不该把请求交给界面')
  } finally {
    await answerer.stop()
    await smtp.close()
  }
})

await checkAsync('提问默认不弹界面卡（卡片弹出来就收不掉）', async () => {
  const smtp = await startFakeSmtp()
  const settings = readSettings({
    address: ADDRESS, authCode: 'x',
    smtp: { host: '127.0.0.1', port: smtp.port, secure: false },
    imap: { host: '127.0.0.1', port: 1, secure: false },
    pollIntervalMs: 30,
    desktopFirstMs: 0,   // 纯邮件模式：不交给界面
    auditFile: join(scratch, 'audit-q2.jsonl'),
  })
  assert.equal(settings.showQuestionCard, false, '默认必须是不弹卡')
  const answerer = createAnswerer({
    settings,
    deps: { sendMail, createWatcher: (options) => new MailboxWatcher(options), log: () => {}, auditFile: join(scratch, 'audit-q2.jsonl') },
    kind: 'question',
  })
  let uiCalled = false
  try {
    void answerer.handle({ ...QUESTION_REQUEST, agent: { session: { id: 's' } } }, () => { uiCalled = true; return new Promise(() => {}) })
      .catch(() => {})
    await waitFor(() => smtp.messages.length === 1, { what: '提问邮件发出' })
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(uiCalled, false, '默认模式下不该把提问交给界面')
  } finally {
    await answerer.stop()
    await smtp.close()
  }
})

// ---------------------------------------------------------------- 任务结束通知

function sessionWith(events, header = {}) {
  return { id: 'session-1', header, seq: events.length, ownEvents: () => events }
}

function userEvent(seq, content) {
  return { type: 'user/message', seq, data: { role: 'user', content } }
}

function assistantEvent(seq, turn, replyText, extra = []) {
  return {
    type: 'assistant/message', seq,
    data: { turn, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: replyText }, ...extra] } },
  }
}

const TURN_EVENTS = [
  { type: 'turn/start', seq: 1, time: 1796139579011, data: { turn: 1 } },
  userEvent(2, [{ type: 'text', text: '第一轮任务' }, { type: 'file', attachment: { name: '旧附件.txt', bytes: 1 } }]),
  assistantEvent(3, 1, '第一轮答复'),
  { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
  { type: 'turn/start', seq: 5, data: { turn: 2 } },
  userEvent(6, [
    { type: 'text', text: '第二轮任务：做一份周报' },
    { type: 'file', attachment: { name: '输入.xlsx', bytes: 10 } },
    { type: 'image', attachment: { name: '截图.png', bytes: 20 } },
  ]),
  {
    type: 'tool/call', seq: 7,
    data: { turn: 2, step: 1, callId: 'c1', name: 'present', arguments: JSON.stringify({ files: [{ path: 'C:\\out\\报告.pdf' }, { path: 'C:\\out\\报告.pdf' }] }) },
  },
  assistantEvent(8, 2, '第二轮答复：已经生成报告。', [{ type: 'file', attachment: { name: '生成结果.docx', bytes: 30 } }]),
  { type: 'turn/end', seq: 9, data: { turn: 2, reason: { kind: 'completed' } } },
]

group('任务结束通知')
check('eventsForTurn 只取本轮，且包含 turn/start 之前的用户消息', () => {
  const current = eventsForTurn(sessionWith(TURN_EVENTS), TURN_EVENTS[8])
  assert.deepEqual(current.map((event) => event.seq), [5, 6, 7, 8, 9])
})
check('collectTurnReport 取最后答复 + 本轮附件名（含 present 交付文件，按名字去重）', () => {
  const report = collectTurnReport(sessionWith(TURN_EVENTS, { cwd: 'C:\\work' }), TURN_EVENTS[8])
  assert.equal(report.reply, '第二轮答复：已经生成报告。')
  assert.deepEqual(report.attachments.map((item) => item.name), ['输入.xlsx', '截图.png', '报告.pdf', '生成结果.docx'])
  assert.equal(report.turn, 2)
  assert.equal(report.cwd, 'C:\\work')
})
check('fallbackTitle 用首条用户消息的首行', () => {
  const session = sessionWith([userEvent(1, [{ type: 'text', text: '  \n  给周报起个标题\n后面还有正文' }])])
  assert.equal(fallbackTitle(session), '给周报起个标题')
})
check('startedAtOf 优先 header.createdAt，退回首条事件 time，都没有用当前时间', () => {
  const base = 1796139579011
  const fromHeader = startedAtOf(sessionWith(TURN_EVENTS, { createdAt: base }))
  assert.equal(fromHeader.getTime(), base)
  const fromEvent = startedAtOf(sessionWith(TURN_EVENTS))
  assert.equal(fromEvent.getTime(), base)
  const fromEventSeconds = startedAtOf(sessionWith([{ type: 'turn/start', seq: 1, time: 1796139579, data: { turn: 1 } }]))
  assert.equal(fromEventSeconds.getTime(), 1796139579000)
  const fallbackValue = startedAtOf(sessionWith([]))
  assert.ok(Math.abs(fallbackValue.getTime() - Date.now()) < 5000, '没有时间来源时应退回当前时间')
})
check('collectTurnReport 带上会话最初开始时间', () => {
  const session = sessionWith(TURN_EVENTS, { createdAt: 1796139579011, cwd: 'C:\\work' })
  const report = collectTurnReport(session, TURN_EVENTS[8])
  assert.equal(report.startedAt.getTime(), 1796139579011)
})

group('交付文件随信附上（恰好 1–2 个才附）')
check('pickEmbeddableDeliverables：0 个或超过 2 个不附，重复路径只算一个，消息里的 file 块不算', () => {
  const call = (paths, seq) => ({ type: 'tool/call', seq, data: { turn: 1, step: 1, callId: 'c', name: 'present', arguments: JSON.stringify({ files: paths.map((path) => ({ path })) }) } })
  assert.deepEqual(pickEmbeddableDeliverables([call(['C:/work/a.pdf'], 1)]), [{ name: 'a.pdf', path: 'C:/work/a.pdf' }])
  assert.deepEqual(pickEmbeddableDeliverables([call(['C:/work/a.pdf'], 1), call(['C:/work/a.pdf'], 2)]), [{ name: 'a.pdf', path: 'C:/work/a.pdf' }])
  assert.deepEqual(pickEmbeddableDeliverables([call(['C:/a.pdf', 'C:/b.docx', 'C:/c.md'], 1)]), [])
  assert.deepEqual(pickEmbeddableDeliverables([]), [])
  assert.deepEqual(pickEmbeddableDeliverables([userEvent(1, [{ type: 'file', attachment: { name: '输入.xlsx' } }])]), [])
  assert.equal(MAX_EMBEDDED_ATTACHMENTS, 2)
})
check('loadAttachments：读成 Buffer、超限/白名单外/缺文件都跳过', () => {
  writeFileSync(join(scratch, '交付A.pdf'), Buffer.from('AAA'))
  writeFileSync(join(scratch, '交付B.txt'), Buffer.from('BBBBBB'))
  const settings = readSettings({ address: ADDRESS, authCode: 'x', taskEndAttachMaxBytes: 4 })
  const items = loadAttachments(
    [
      { name: '交付A.pdf', path: join(scratch, '交付A.pdf') },
      { name: '交付B.txt', path: join(scratch, '交付B.txt') },
      { name: '不存在.txt', path: join(scratch, '不存在.txt') },
    ],
    settings,
  )
  assert.deepEqual(items.map((item) => item.name), ['交付A.pdf'])
  assert.equal(items[0].contentType, 'application/pdf')
  assert.ok(items[0].content.equals(Buffer.from('AAA')))
  const blocked = loadAttachments([{ name: '交付A.pdf', path: join(scratch, '交付A.pdf') }], readSettings({ address: ADDRESS, authCode: 'x', taskEndAttachWhitelist: ['.docx'] }))
  assert.deepEqual(blocked, [])
})
await checkAsync('1 个交付文件 → turn/end 邮件真的带上附件本体', async () => {
  writeFileSync(join(scratch, '周报.pdf'), Buffer.from('PDFPDF'))
  const sent = []
  const auditPath = join(scratch, 'audit-attach.jsonl')
  const notifier = createTaskEndNotifier({
    settings: readSettings({ address: ADDRESS, authCode: 'x', taskEndAttachDeliverables: true, auditFile: auditPath }),
    deps: {
      sendMail: async (options) => { sent.push(options); return { messageId: options.messageId } },
      log: () => {},
      auditFile: auditPath,
    },
    resolveTitle: () => '单交付',
  })
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    userEvent(2, [{ type: 'text', text: '做周报' }]),
    { type: 'tool/call', seq: 3, data: { turn: 1, step: 1, callId: 'c1', name: 'present', arguments: JSON.stringify({ files: [{ path: join(scratch, '周报.pdf') }] }) } },
    assistantEvent(4, 1, '周报好了。'),
    { type: 'turn/end', seq: 5, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  notifier.handle(sessionWith(events, {}), events[4])
  await notifier.stop()
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].attachments.map((item) => item.name), ['周报.pdf'])
  assert.ok(sent[0].attachments[0].content.equals(Buffer.from('PDFPDF')))
  assert.ok(sent[0].text.includes('周报.pdf（交付文件，已附上）'))
  assert.ok(sent[0].text.includes('1 个交付文件已作为附件附上'))
  await waitFor(() => existsSync(auditPath) && readFileSync(auditPath, 'utf8').includes('"task-end"'), { what: '审计落盘' })
  const auditLine = readFileSync(auditPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).find((entry) => entry.kind === 'task-end')
  assert.deepEqual(auditLine.embedded, ['周报.pdf'])
})
await checkAsync('3 个交付文件或关掉开关 → 恢复只列名字、不带附件', async () => {
  const call = (paths, seq) => ({ type: 'tool/call', seq, data: { turn: 1, step: 1, callId: 'c', name: 'present', arguments: JSON.stringify({ files: paths.map((path) => ({ path })) }) } })
  const end = { type: 'turn/end', seq: 9, data: { turn: 1, reason: { kind: 'completed' } } }
  const deps = { sendMail: async (options) => { sent.push(options); return { messageId: options.messageId } }, log: () => {} }
  const sent = []

  const manyEvents = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    userEvent(2, [{ type: 'text', text: '干活' }]),
    call(['C:/a.pdf', 'C:/b.pdf', 'C:/c.pdf'], 3),
    assistantEvent(4, 1, '好了'),
    end,
  ]
  const many = createTaskEndNotifier({ settings: readSettings({ address: ADDRESS, authCode: 'x', auditFile: join(scratch, 'audit-many.jsonl') }), deps, resolveTitle: () => '多交付' })
  many.handle(sessionWith(manyEvents, {}), end)
  await many.stop()
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].attachments, [])
  assert.ok(sent[0].text.includes('（本邮件不带附件本体，只列名字）'))

  const singleEvents = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    userEvent(2, [{ type: 'text', text: '干活' }]),
    call(['C:/a.pdf'], 3),
    assistantEvent(4, 1, '好了'),
    end,
  ]
  const off = createTaskEndNotifier({ settings: readSettings({ address: ADDRESS, authCode: 'x', taskEndAttachDeliverables: false, auditFile: join(scratch, 'audit-off.jsonl') }), deps, resolveTitle: () => '关了' })
  off.handle(sessionWith(singleEvents, {}), end)
  await off.stop()
  assert.equal(sent.length, 2)
  assert.deepEqual(sent[1].attachments, [])
})
check('describeEndReason 覆盖完成、中止、出错', () => {
  assert.equal(describeEndReason({ kind: 'completed' }), '正常完成')
  assert.match(describeEndReason({ kind: 'aborted', reason: { kind: 'user' } }), /已中止：用户中止/)
  assert.match(describeEndReason({ kind: 'error', error: { message: 'rate limited' } }), /出错：rate limited/)
})
check('buildTaskEndMail 有会话名、开始时间、最后答复、附件名，并注明不带附件本体', () => {
  const settings = readSettings({ address: ADDRESS, authCode: 'x' })
  const mail = buildTaskEndMail({
    settings,
    title: '写周报',
    report: {
      sessionId: 'session-1', cwd: 'C:\\work', turn: 1, reason: { kind: 'completed' },
      reply: '完成了，请查收。', attachments: [{ name: '周报.docx', kind: '交付文件' }],
      startedAt: new Date(1796139579011),
    },
    now: new Date(1796139579011 + 60000),
  })
  assert.equal(mail.subject, '[DSH 完成] 写周报 任务结束')
  assert.ok(mail.text.includes('会话名称：写周报（最初开始时间：2026/12/01 23:39:39）'))
  assert.ok(mail.html.includes('写周报（最初开始时间：2026/12/01 23:39:39）'))
  assert.ok(mail.text.includes('时间：2026/12/01 23:40:39'))
  assert.ok(mail.text.includes('【最后一次对话答复】\n完成了，请查收。'))
  assert.ok(mail.text.includes('周报.docx（交付文件）'))
  assert.ok(mail.text.includes('（本邮件不带附件本体，只列名字）'))
})
check('buildTaskEndMail 没有开始时间时退回发送时间，邮件照发', () => {
  const settings = readSettings({ address: ADDRESS, authCode: 'x' })
  const mail = buildTaskEndMail({
    settings,
    title: '没有时间来源',
    report: { sessionId: 's', reason: { kind: 'completed' }, reply: '好', attachments: [] },
    now: new Date(1796139579011),
  })
  assert.ok(mail.text.includes('会话名称：没有时间来源（最初开始时间：2026/12/01 23:39:39）'))
})
check('taskEndMaxReplyChars 截断长答复并注明', () => {
  const settings = readSettings({ address: ADDRESS, authCode: 'x', taskEndMaxReplyChars: 5 })
  const mail = buildTaskEndMail({
    settings,
    title: '长答复',
    report: { sessionId: 's', reason: { kind: 'completed' }, reply: '0123456789', attachments: [] },
  })
  assert.ok(mail.text.includes('01234'))
  assert.ok(mail.text.includes('已截断'))
})
await checkAsync('turn/end → 发一封完成邮件；同一轮重复事件只发一次', async () => {
  const settings = readSettings({ address: ADDRESS, authCode: 'x', auditFile: join(scratch, 'audit-task-end.jsonl') })
  const sent = []
  const notifier = createTaskEndNotifier({
    settings,
    deps: {
      sendMail: async (options) => { sent.push(options); return { messageId: options.messageId } },
      log: () => {},
      auditFile: join(scratch, 'audit-task-end.jsonl'),
    },
    resolveTitle: () => '周报任务',
  })
  const session = sessionWith(TURN_EVENTS, {})
  notifier.handle(session, TURN_EVENTS[8])
  notifier.handle(session, TURN_EVENTS[8])
  await notifier.stop()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].to, ADDRESS)
  assert.equal(sent[0].fromName, 'DSH 完成', '完成邮件发件人显示名应是 taskEndDisplayName')
  assert.equal(sent[0].extraHeaders['X-DSH-Task-End'], '1')
  assert.ok(sent[0].subject.includes('周报任务'))
  assert.ok(sent[0].text.includes('第二轮答复：已经生成报告。'))
  assert.ok(sent[0].text.includes('会话名称：周报任务（最初开始时间：2026/12/01 23:39:39）'))
  assert.ok(sent[0].text.includes('报告.pdf'))
  assert.deepEqual(sent[0].attachments, [], '这轮的交付文件路径不存在，不该附上本体')
})
await checkAsync('子会话、分叉、关闭开关都不发', async () => {
  const base = readSettings({ address: ADDRESS, authCode: 'x', auditFile: join(scratch, 'audit-task-skip.jsonl') })
  const sent = []
  const deps = {
    sendMail: async (options) => { sent.push(options); return { messageId: options.messageId } },
    log: () => {},
    auditFile: join(scratch, 'audit-task-skip.jsonl'),
  }
  const end = TURN_EVENTS[8]

  const subagent = createTaskEndNotifier({ settings: base, deps, resolveTitle: () => '子任务' })
  subagent.handle(sessionWith(TURN_EVENTS, { origin: 'subagent' }), end)
  await subagent.stop()

  const nested = createTaskEndNotifier({ settings: base, deps, resolveTitle: () => '子任务' })
  nested.handle(sessionWith(TURN_EVENTS, { parentSession: 'parent-1' }), end)
  await nested.stop()

  const forked = createTaskEndNotifier({ settings: base, deps, resolveTitle: () => '分叉任务' })
  const forkedEnd = { type: 'turn/end', seq: 1, data: { turn: 1, reason: { kind: 'forked' } } }
  forked.handle(sessionWith([forkedEnd]), forkedEnd)
  await forked.stop()

  const off = createTaskEndNotifier({
    settings: readSettings({ address: ADDRESS, authCode: 'x', notifyOnTurnEnd: false, auditFile: join(scratch, 'audit-task-skip.jsonl') }),
    deps,
    resolveTitle: () => '关闭了',
  })
  off.handle(sessionWith(TURN_EVENTS), end)
  await off.stop()

  assert.equal(sent.length, 0)
})
check('任务结束配置的默认值正确', () => {
  const settings = readSettings({ address: ADDRESS, authCode: 'x' })
  assert.equal(settings.notifyOnTurnEnd, true)
  assert.equal(settings.taskEndSubjectPrefix, '[DSH 完成]')
  assert.equal(settings.taskEndMaxReplyChars, 0)
  assert.equal(settings.taskEndAttachDeliverables, true)
  assert.equal(settings.taskEndAttachMaxBytes, 20 * 1024 * 1024)
  assert.deepEqual(settings.taskEndAttachWhitelist, [])
})
await checkAsync('没配 auditFile 时不落盘，也不报警告', async () => {
  const warnings = []
  await appendAudit(undefined, { kind: 'noop' }, (message) => warnings.push(message))
  await appendAudit('', { kind: 'noop' }, (message) => warnings.push(message))
  assert.deepEqual(warnings, [])
})

// ---------------------------------------------------------------- 桌面优先 + 邮件待命

group('桌面优先（界面 30 秒没结论才发邮件）')

/** 造一个假 next()：能自己决定什么时候给结论，用来模拟「人点了界面」。 */
function fakeUiChain() {
  const state = { calls: 0, resolve: null, reject: null }
  const next = () => {
    state.calls += 1
    return new Promise((resolve, reject) => {
      state.resolve = resolve
      state.reject = reject
    })
  }
  return { state, next }
}

function fastSettings(extra = {}) {
  return readSettings({ address: ADDRESS, authCode: 'x', pollIntervalMs: 10, ...extra })
}

check('desktopFirstMs 默认 30000，idleAfterMailMs 默认 1800000（半小时）', () => {
  const settings = readSettings({ address: ADDRESS, authCode: 'x' })
  assert.equal(settings.desktopFirstMs, 30000)
  assert.equal(settings.idleAfterMailMs, 1800000)
  assert.equal(settings.allowMailCommands, true)
})

await checkAsync('界面在窗口内点了 → 一封邮件都不发', async () => {
  const sent = []
  const answerer = createAnswerer({
    settings: fastSettings(),
    deps: {
      sendMail: async (options) => { sent.push(options); return { messageId: options.messageId } },
      createWatcher: () => ({ poll: async () => [], close: async () => {} }),
      log: () => {},
      auditFile: '',
    },
  })
  const ui = fakeUiChain()
  const answer = answerer.handle(
    { toolName: 'bash', reason: 'x', callId: 'c1', agent: { id: 'a', session: { id: 's' } } },
    ui.next,
  )
  await waitFor(() => ui.state.resolve !== null, { what: '界面被问过' })
  ui.state.resolve('allowed-once')
  assert.equal(await answer, 'allowed-once')
  // 界面在 30 秒窗口内给结论 → 取消发信。
  assert.equal(sent.length, 0)
  await answerer.stop()
})

await checkAsync('界面到点没结论 → 发邮件，并且仍然按邮件放行', async () => {
  const smtp = await startFakeSmtp()
  const imap = await startFakeImap({ uidNext: 100 })
  const hints = []
  const settings = fastSettings({
    smtp: { host: '127.0.0.1', port: smtp.port, secure: false },
    imap: { host: '127.0.0.1', port: imap.port, secure: false },
    desktopFirstMs: 60,
  })
  const answerer = createAnswerer({
    settings,
    deps: {
      sendMail,
      createWatcher: (options) => new MailboxWatcher(options),
      log: (message) => { if (message.includes('没有结论')) hints.push(message) },
      auditFile: join(scratch, 'audit-desktop-first.jsonl'),
    },
  })
  const ui = fakeUiChain()
  const answer = answerer.handle(
    { toolName: 'bash', reason: 'x', callId: 'c1', agent: { id: 'a', session: { id: 's' } } },
    ui.next,
  )
  try {
    await waitFor(() => smtp.messages.length === 1, { timeoutMs: 5000, what: '超时后发出邮件' })
    assert.equal(ui.state.calls, 1, '界面应该先被问过（否则没人能在那 60 毫秒里点）')
    assert.ok(hints.length > 0, '超时该有日志')
    const { headerText } = splitMessage(smtp.messages[0])
    const found = /#([0-9a-f]{8})/.exec(parseHeaders(headerText).decoded('subject') ?? '')
    assert.ok(found !== null, '邮件主题里要有令牌')
    imap.push(replyMessage({ uid: 100, token: found[1], decision: '同意' }))
    assert.equal(await answer, 'allowed-once')
  } finally {
    await answerer.stop()
    await smtp.close()
    await imap.close()
  }
})

await checkAsync('desktopFirstMs=0 → 恢复老行为：立刻发邮件、不弹卡', async () => {
  const smtp = await startFakeSmtp()
  const settings = fastSettings({ smtp: { host: '127.0.0.1', port: smtp.port, secure: false }, desktopFirstMs: 0 })
  const answerer = createAnswerer({
    settings,
    deps: {
      sendMail,
      createWatcher: () => ({ poll: async () => [], close: async () => {} }),
      log: () => {},
      auditFile: '',
    },
  })
  const ui = fakeUiChain()
  const answer = answerer.handle(
    { toolName: 'bash', reason: 'x', callId: 'c1', agent: { id: 'a', session: { id: 's' } } },
    ui.next,
  )
  try {
    await waitFor(() => smtp.messages.length === 1, { timeoutMs: 3000, what: '立刻发邮件' })
    assert.equal(ui.state.calls, 0, '老行为是「不弹卡」，界面不该被问')
  } finally {
    // 这里故意让请求一直悬着（邮件永不来）；stop() 会把它 reject 掉，是 fail-closed 的正常行为。
    void answer.catch(() => {})
    await answerer.stop()
    await smtp.close()
  }
})

await checkAsync('这台机器上没有可点的界面（审批回 unavailable）→ 不白等 30 秒，立刻发信', async () => {
  const smtp = await startFakeSmtp()
  const settings = fastSettings({
    smtp: { host: '127.0.0.1', port: smtp.port, secure: false },
    imap: { host: '127.0.0.1', port: 1, secure: false },
    desktopFirstMs: 30000,   // 30 秒：真等就超时了
  })
  const hints = []
  const answerer = createAnswerer({
    settings,
    deps: {
      sendMail,
      createWatcher: () => ({ poll: async () => [], close: async () => {} }),
      log: (message) => hints.push(message),
      auditFile: '',
    },
  })
  try {
    // 没有浏览器应答者时，审批瀑布的兜底就是 unavailable（fail-closed 的常量，不是人点的）。
    void answerer.handle(
      { toolName: 'bash', reason: 'x', callId: 'c1', agent: { id: 'a', session: { id: 's' } } },
      () => Promise.resolve('unavailable'),
    ).catch(() => {})
    await waitFor(() => smtp.messages.length === 1, { timeoutMs: 3000, what: '立刻发信' })
    assert.ok(hints.some((line) => line.includes('没有可点的界面')), '该留下「界面不可用」的日志')
  } finally {
    await answerer.stop()
    await smtp.close()
  }
})

await checkAsync('提问那条路抛错（没有应答者）→ 也立刻发信，不卡住', async () => {
  const smtp = await startFakeSmtp()
  const settings = fastSettings({
    smtp: { host: '127.0.0.1', port: smtp.port, secure: false },
    imap: { host: '127.0.0.1', port: 1, secure: false },
    desktopFirstMs: 30000,
  })
  const answerer = createAnswerer({
    settings,
    deps: {
      sendMail,
      createWatcher: () => ({ poll: async () => [], close: async () => {} }),
      log: () => {},
      auditFile: '',
    },
    kind: 'question',
  })
  try {
    void answerer.handle(
      { ...QUESTION_REQUEST, agent: { id: 'a', session: { id: 's' } } },
      () => Promise.reject(new Error('no answerer')),
    ).catch(() => {})
    await waitFor(() => smtp.messages.length === 1, { timeoutMs: 3000, what: '立刻发提问邮件' })
  } finally {
    await answerer.stop()
    await smtp.close()
  }
})

group('邮件待命（发完完成邮件等半小时）')

check('screenCommandHeaders：认本人的新邮件，不要求是回复', () => {
  const header = [
    `From: 本人 <${ADDRESS}>`,
    `Subject: ${encodeHeader('把报告再发一份 PDF')}`,
    'Message-ID: <new-1@163.com>',
    '',
  ].join('\r\n')
  const hit = screenCommandHeaders(header, { address: ADDRESS })
  assert.ok(hit !== null, '新写的邮件（没有 In-Reply-To）也该认')
  assert.equal(hit.subject, '把报告再发一份 PDF')
})

check('screenCommandHeaders：外人不认、我们自己的通知不认', () => {
  const outsider = ['From: 路人 <someone@example.com>', 'Subject: 我也要', '', ''].join('\r\n')
  assert.equal(screenCommandHeaders(outsider, { address: ADDRESS }), null)

  const ownNotice = [`From: ${ADDRESS}`, 'Subject: 完成', 'X-DSH-Task-End: 1', ''].join('\r\n')
  assert.equal(screenCommandHeaders(ownNotice, { address: ADDRESS }), null)

  const approvalNotice = [`From: ${ADDRESS}`, 'Subject: 审批', 'X-DSH-Approval: notify', ''].join('\r\n')
  assert.equal(screenCommandHeaders(approvalNotice, { address: ADDRESS }), null)
})

/** 造一封「待命期收到的命令邮件」。 */
function commandMessage({ uid = 500, text = '把报告再发一份 PDF', from = ADDRESS }) {
  const header = [
    `From: 本人 <${from}>`,
    `To: <${ADDRESS}>`,
    `Subject: ${encodeHeader('继续')}`,
    `Message-ID: <cmd-${uid}@163.com>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
  ].join('\r\n')
  return { uid, header, body: Buffer.from(`${text}\n`, 'utf8').toString('base64') }
}

/** 造一个总共只回一次假的收件箱（返回结构与真实 watcher 一致：headerText / bodyText）。 */
function fakeWatcher(messages, { delayMs = 0 } = {}) {
  let served = false
  return {
    poll: async ({ filter }) => {
      if (served) return []
      served = true
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs))
      return messages
        .filter((message) => filter(message.header))
        .map((message) => ({ uid: message.uid, headerText: message.header, bodyText: message.body }))
    },
    close: async () => {},
  }
}

await checkAsync('完成邮件之后开的窗口：窗口内的命令被投回那个会话', async () => {
  const delivered = []
  const settings = fastSettings({ idleAfterMailMs: 300000 })
  const commander = createMailCommander({
    settings,
    deps: {
      createWatcher: () => fakeWatcher([commandMessage({ uid: 501 })]),
      deliverPrompt: async (sessionId, text) => { delivered.push({ sessionId, text }) },
      log: () => {},
      auditFile: join(scratch, 'audit-commander.jsonl'),
    },
  })
  try {
    commander.open({ id: 'session-42', header: {} }, { title: '写周报' })
    assert.equal(commander.windows().length, 1)
    await waitFor(() => delivered.length === 1, { timeoutMs: 3000, what: '投递命令' })
    assert.equal(delivered[0].sessionId, 'session-42')
    assert.match(delivered[0].text, /^\[邮件指令\] 把报告再发一份 PDF/)
  } finally {
    await commander.stop()
  }
})

await checkAsync('窗口期收到的是审批回复（带待办令牌）→ 不抢，交给 answerer', async () => {
  const delivered = []
  const settings = fastSettings({ idleAfterMailMs: 300000 })
  const commander = createMailCommander({
    settings,
    deps: {
      createWatcher: () => fakeWatcher([commandMessage({ uid: 502, text: '同意 #aaaa1111' })]),
      deliverPrompt: async (sessionId, text) => { delivered.push({ sessionId, text }) },
      pendingTokens: () => ['aaaa1111'],
      log: () => {},
      auditFile: '',
    },
  })
  try {
    commander.open({ id: 'session-7', header: {} }, { title: '审批中' })
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(delivered.length, 0, '带令牌的答复不该被当成命令')
  } finally {
    await commander.stop()
  }
})

await checkAsync('过期后收到命令 → 不投递（窗口只有半小时）', async () => {
  const delivered = []
  const settings = fastSettings({ idleAfterMailMs: 40 })
  const commander = createMailCommander({
    settings,
    deps: {
      // 收信比窗口慢：等这封邮件被读到时，窗口已经关了。
      createWatcher: () => fakeWatcher([commandMessage({ uid: 503 })], { delayMs: 200 }),
      deliverPrompt: async (sessionId, text) => { delivered.push({ sessionId, text }) },
      log: () => {},
      auditFile: '',
    },
  })
  try {
    commander.open({ id: 'session-9', header: {} }, { title: '短窗口' })
    await waitFor(() => commander.windows().length === 0, { timeoutMs: 2000, what: '窗口过期' })
    await new Promise((resolve) => setTimeout(resolve, 400))
    assert.equal(delivered.length, 0, '窗口过期后不该再投递')
  } finally {
    await commander.stop()
  }
})

await checkAsync('子会话 / 分叉 / 关闭开关都不开窗口', async () => {
  const settings = fastSettings()
  const commander = createMailCommander({
    settings,
    deps: { createWatcher: () => fakeWatcher([]), deliverPrompt: async () => {}, log: () => {}, auditFile: '' },
  })
  commander.open({ id: 'sub-1', header: { origin: 'subagent' } }, { title: '子任务' })
  commander.open({ id: 'sub-2', header: { parentSession: 'p' } }, { title: '子里' })
  assert.equal(commander.windows().length, 0)

  const off = createMailCommander({
    settings: fastSettings({ idleAfterMailMs: 0 }),
    deps: { createWatcher: () => fakeWatcher([]), deliverPrompt: async () => {}, log: () => {}, auditFile: '' },
  })
  off.open({ id: 'top', header: {} }, { title: '顶层' })
  assert.equal(off.windows().length, 0)
  await commander.stop()
  await off.stop()
})

await checkAsync('同一会话再次收尾 → 窗口顺延而不是叠第二个', async () => {
  const settings = fastSettings({ idleAfterMailMs: 300000 })
  const commander = createMailCommander({
    settings,
    deps: { createWatcher: () => fakeWatcher([]), deliverPrompt: async () => {}, log: () => {}, auditFile: '' },
  })
  try {
    commander.open({ id: 'session-5', header: {} }, { title: '甲' })
    const first = commander.windows()[0].deadline
    await new Promise((resolve) => setTimeout(resolve, 30))
    commander.open({ id: 'session-5', header: {} }, { title: '甲' })
    assert.equal(commander.windows().length, 1)
    assert.ok(commander.windows()[0].deadline >= first, '顺延后截止时间不该倒退')
  } finally {
    await commander.stop()
  }
})

await checkAsync('完成邮件发出去才开窗口；发信失败不开', async () => {
  const opened = []
  const settings = fastSettings()
  const base = {
    log: () => {},
    auditFile: '',
    onDelivered: (session, info) => opened.push({ sessionId: session.id, title: info.title }),
  }
  const ok = createTaskEndNotifier({
    settings,
    deps: { ...base, sendMail: async (options) => ({ messageId: options.messageId }) },
    resolveTitle: () => '会成功的',
  })
  ok.handle(sessionWith(TURN_EVENTS, {}), TURN_EVENTS[8])
  await ok.stop()
  assert.equal(opened.length, 1)
  assert.equal(opened[0].title, '会成功的')

  opened.length = 0
  const bad = createTaskEndNotifier({
    settings,
    deps: { ...base, sendMail: async () => { throw new Error('SMTP 不通') } },
    resolveTitle: () => '会失败的',
  })
  bad.handle(sessionWith(TURN_EVENTS, {}), TURN_EVENTS[8])
  await bad.stop()
  assert.equal(opened.length, 0, '信没发出去就没有可回的信，不该开窗口')
})

/** 造一封「待命期收到的、真正的回信」：带 In-Reply-To 与 Re: 主题。 */
function replyMessage2({ uid = 700, text = '同意 #deadbeef', subject = 'Re: [DSH 审批] #deadbeef 需要你批准：bash', from = ADDRESS }) {
  const header = [
    `From: 本人 <${from}>`,
    `To: <${ADDRESS}>`,
    `Subject: ${encodeHeader(subject)}`,
    `Message-ID: <reply-${uid}@163.com>`,
    'In-Reply-To: <dsh-approval-000@163.com>',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
  ].join('\r\n')
  return { uid, header, body: Buffer.from(`${text}\n`, 'utf8').toString('base64') }
}

await checkAsync('多个会话同时在待命 + 没点名 → 丢弃，绝不猜投给谁', async () => {
  const delivered = []
  const settings = fastSettings({ idleAfterMailMs: 300000 })
  const commander = createMailCommander({
    settings,
    deps: {
      createWatcher: () => fakeWatcher([commandMessage({ uid: 601, text: '顺便把图也换了' })]),
      deliverPrompt: async (sessionId, text) => { delivered.push({ sessionId, text }) },
      log: () => {},
      auditFile: '',
    },
  })
  try {
    commander.open({ id: 'session-A', header: {} }, { title: '写周报' })
    commander.open({ id: 'session-B', header: {} }, { title: '改配置' })
    assert.equal(commander.windows().length, 2)
    await new Promise((resolve) => setTimeout(resolve, 400))
    assert.equal(delivered.length, 0, '两个会话都在待命、信里又没点名，不能投给任何一个')
  } finally {
    await commander.stop()
  }
})

await checkAsync('多会话待命时，正文点名会话名 → 投给点名的那个', async () => {
  const delivered = []
  const settings = fastSettings({ idleAfterMailMs: 300000 })
  const commander = createMailCommander({
    settings,
    deps: {
      createWatcher: () => fakeWatcher([commandMessage({ uid: 602, text: '写周报：第 3 节再展开点' })]),
      deliverPrompt: async (sessionId, text) => { delivered.push({ sessionId, text }) },
      log: () => {},
      auditFile: '',
    },
  })
  try {
    commander.open({ id: 'session-A', header: {} }, { title: '写周报' })
    commander.open({ id: 'session-B', header: {} }, { title: '改配置' })
    await waitFor(() => delivered.length === 1, { timeoutMs: 3000, what: '投递到点名的会话' })
    assert.equal(delivered[0].sessionId, 'session-A', '应该投给标题被点名的那一个')
  } finally {
    await commander.stop()
  }
})

await checkAsync('已结算审批的回复（令牌不再待办）→ 绝不当成命令投进会话', async () => {
  const delivered = []
  const settings = fastSettings({ idleAfterMailMs: 300000 })
  const commander = createMailCommander({
    settings,
    deps: {
      // 一封真正的回复（带 In-Reply-To），内容是「同意 #deadbeef」，但那个令牌早就结算完了
      createWatcher: () => fakeWatcher([replyMessage2({ uid: 603, text: '同意 #deadbeef' })]),
      deliverPrompt: async (sessionId, text) => { delivered.push({ sessionId, text }) },
      pendingTokens: () => [], // 没有任何待办
      log: () => {},
      auditFile: '',
    },
  })
  try {
    commander.open({ id: 'session-A', header: {} }, { title: '某个会话' })
    await new Promise((resolve) => setTimeout(resolve, 400))
    assert.equal(delivered.length, 0, '过期/已结算的审批回复不能被当成新命令')
  } finally {
    await commander.stop()
  }
})

await checkAsync('新写的命令（不是回复）即使提到令牌也照样投递', async () => {
  const delivered = []
  const settings = fastSettings({ idleAfterMailMs: 300000 })
  const commander = createMailCommander({
    settings,
    deps: {
      // 主题不是 Re:，也没有 In-Reply-To → 是一封新写的信
      createWatcher: () => fakeWatcher([commandMessage({ uid: 604, text: '上次那个 #deadbeef 已完成，继续改配置' })]),
      deliverPrompt: async (sessionId, text) => { delivered.push({ sessionId, text }) },
      pendingTokens: () => [],
      log: () => {},
      auditFile: '',
    },
  })
  try {
    commander.open({ id: 'session-A', header: {} }, { title: '某个会话' })
    await waitFor(() => delivered.length === 1, { timeoutMs: 3000, what: '投递新命令' })
    assert.equal(delivered[0].sessionId, 'session-A')
  } finally {
    await commander.stop()
  }
})

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
if (fail > 0) process.exitCode = 1
else console.log('全部通过')
