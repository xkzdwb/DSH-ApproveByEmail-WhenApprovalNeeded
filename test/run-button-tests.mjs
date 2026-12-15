// 离线回归：邮件里的按钮（reply / copy / off 三种形态）。
// 跑法（在插件目录下）：node test/run-button-tests.mjs（退出码 0 = 全过）
// 不联网、不发信：按钮服务只监听 127.0.0.1，端口随机。
//
// 本套测试守的两个核心不变式：
//   1. reply 形态（默认）：按钮是 mailto，**不出现任何 http 链接** —— 点它不打开网页，
//      只打开一封已经填好「同意/拒绝 #令牌」的回信。
//   2. 任何形态下，**点按钮都不产生结论**：copy 页不结算；mailto 也只是写好消息。
import assert from 'node:assert/strict'
import { readSettings } from '../src/config.mjs'
import { createButtonHub, COPY_HINT } from '../src/button.mjs'
import { buildNotification, buildReplyMailto } from '../src/notify.mjs'
import { createAnswerer } from '../src/answerer.mjs'
import { screenHeaders, readDecision } from '../src/decision.mjs'
import { buildMail, splitMessage } from '../src/mime.mjs'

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

const ADDRESS = 'sender@example.com'
const OWNER = 'approver@example.com'
const settings = (extra = {}) => readSettings({ address: ADDRESS, allowFrom: [OWNER], authCode: 'x', desktopFirstMs: 0, ...extra })

/** 起一个只在本机回环上、端口随机的按钮服务（测试里不占 0.0.0.0）。 */
async function hub(extra = {}) {
  const s = settings({ buttonHost: '127.0.0.1', buttonPort: 0, ...extra })
  const buttons = createButtonHub({ settings: s, log: () => {} })
  await buttons.ready()
  return { buttons, settings: s }
}

const get = async (url, init) => {
  try {
    return await fetch(url, { redirect: 'manual', ...init })
  } catch (error) {
    throw new Error(`fetch ${url} 失败：${error?.message ?? error} / cause=${error?.cause?.message ?? error?.cause?.code ?? '-'}`)
  }
}

/** 从邮件 HTML 里取出按钮链接（还原实体）。 */
const hrefsOf = (html) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&'))

const REQ = { toolName: 'bash', reason: '写工作区外', callId: 'c1', agent: { id: 'a', session: { id: 's' } } }

console.log('\n邮件按钮 · 配置')
check("默认是 off 形态（纯文字、没有任何按钮和链接）", () => {
  const s = settings()
  assert.equal(s.mailButtonMode, 'off')
  assert.equal(s.mailButtons, false)
})
check('buttonConfirmMode 已彻底移除（点了不再有「模式」这回事）', () => {
  const s = settings({ buttonConfirmMode: 'instant' })
  assert.equal('buttonConfirmMode' in s, false, '这个配置项不应再存在')
})
check('旧的 mailButtons: true 不再能打开按钮（必须显式写形态）', () => {
  const s = settings({ mailButtons: true })
  assert.equal(s.mailButtonMode, 'off')
  assert.equal(s.mailButtons, false)
})
check("显式 mailButtonMode: 'reply' 才启用 mailto 按钮", () => {
  const s = settings({ mailButtonMode: 'reply' })
  assert.equal(s.mailButtonMode, 'reply')
  assert.equal(s.mailButtons, true)
})
check("显式 mailButtonMode: 'copy' 才启用网页按钮", () => {
  const s = settings({ mailButtonMode: 'copy' })
  assert.equal(s.mailButtonMode, 'copy')
  assert.equal(s.mailButtons, true)
})
check('mailButtonMode 写错时退回 off（绝不该悄悄放出一个链接）', () => {
  assert.equal(settings({ mailButtonMode: 'nonsense' }).mailButtonMode, 'off')
})

console.log('\n邮件按钮 · 默认形态（纯文字：零按钮、零链接）')
check('邮件里没有任何 a 标签、没有任何链接', () => {
  const token = 'a1b2c3d4'
  const { html, text, subject } = buildNotification({ settings: settings(), token, req: REQ })
  assert.ok(subject.includes(token), '主题里要有令牌')
  assert.ok(!html.includes('<a '), '不该有任何链接（按钮就是链接）')
  assert.ok(!html.includes('mailto:'), '不该有 mailto')
  assert.ok(!/https?:\/\//.test(html), '不该有 http 链接')
  assert.equal(hrefsOf(html).length, 0, '一个链接都不该有')
  assert.ok(text.includes(`同意 #${token}`), '纯文本里要有同意那行')
  assert.ok(text.includes(`拒绝 #${token}`), '纯文本里要有拒绝那行')
})
check('两行答案各自独占一行、前后留空行（长按能选中完整一行）', () => {
  const token = 'a1b2c3d4'
  const { text } = buildNotification({ settings: settings(), token, req: REQ })
  const lines = text.split('\n')
  const allowIdx = lines.indexOf(`同意 #${token}`)
  const denyIdx = lines.indexOf(`拒绝 #${token}`)
  assert.ok(allowIdx > 0, '「同意 #令牌」必须自己占一整行（不带前缀）')
  assert.ok(denyIdx > 0, '「拒绝 #令牌」必须自己占一整行（不带前缀）')
  assert.equal(lines[allowIdx - 1], '', '前面要有空行隔开')
  assert.equal(lines[allowIdx + 1], '', '后面要有空行隔开')
  assert.equal(lines[denyIdx - 1], '', '前面要有空行隔开')
})
check('HTML 里两行答案字号放大（>= 20px）且各自独立成块', () => {
  const token = 'a1b2c3d4'
  const { html } = buildNotification({ settings: settings(), token, req: REQ })
  const big = [...html.matchAll(/font-size:(\d+)px/g)].map((m) => Number(m[1]))
  assert.ok(Math.max(...big) >= 20, `要有大字号（最大 ${Math.max(...big)}px）`)
  // 每行答案被单独包在一个块里，复制时不会带上说明文字
  assert.ok(html.includes(`>同意 #${token}<`), '同意那行要自己一个元素')
  assert.ok(html.includes(`>拒绝 #${token}<`), '拒绝那行要自己一个元素')
})
check('两行答案在 HTML 里用 user-select:all（iOS 长按一次选中整块）', () => {
  const { html } = buildNotification({ settings: settings(), token: 'a1b2c3d4', req: REQ })
  assert.ok(html.includes('user-select:all'), '要给「长按整块选中」留后路')
})
check('令牌行也放大（要复制的其实有两处）', () => {
  const { html } = buildNotification({ settings: settings(), token: 'a1b2c3d4', req: REQ })
  assert.match(html, /font-size:18px[^>]*>令牌/, '令牌那行应比正文大')
})

console.log('\n邮件正文 · 会话名与会话最初开始时间')
check('审批邮件带上「会话名称（最初开始时间）」', () => {
  const { text, html } = buildNotification({
    settings: settings(),
    token: 'a1b2c3d4',
    req: REQ,
    session: { title: '写周报', startedAt: new Date('2026-12-01T15:39:39Z') },
  })
  assert.ok(text.includes('会话名称：写周报（最初开始时间：2026/12/01 23:39:39）'), `纯文本里要有会话名称：\n${text}`)
  assert.ok(html.includes('写周报（最初开始时间：2026/12/01 23:39:39）'), 'HTML 表格里也要有')
  // 会话名称（标题 + 最初开始时间）必须排在会话编码前面 —— 与完成邮件同一顺序。
  assert.ok(text.indexOf('会话名称：') < text.indexOf('会话：'), '纯文本里会话名称要在会话编码前')
  assert.ok(html.indexOf('>会话名称<') < html.indexOf('>会话<'), 'HTML 里会话名称要在会话编码前')
})
check('会话信息取不到时只少一行，不影响其它字段', () => {
  const { text } = buildNotification({ settings: settings(), token: 'a1b2c3d4', req: REQ })
  assert.ok(!text.includes('会话名称：'), '取不到就不写这一行')
  assert.ok(text.includes('会话：'), '会话 id 那行照旧')
})

check('默认形态不提示任何「按钮」', () => {
  const { text, html } = buildNotification({ settings: settings(), token: 'a1b2c3d4', req: REQ })
  assert.ok(!text.includes('按钮'), '纯文本里不该提按钮')
  assert.ok(!html.includes('按钮'), 'HTML 里也不该提按钮')
})

console.log('\n邮件按钮 · reply 形态（显式开启才有）')
check('两个按钮都是 mailto，且不含任何 http 链接', () => {
  const token = 'a1b2c3d4'
  const { html, text, subject } = buildNotification({ settings: settings({ mailButtonMode: 'reply' }), token, req: REQ })
  assert.ok(subject.includes(token), '主题里要有令牌')
  assert.ok(!html.includes('http://'), '不该出现 http 链接')
  assert.ok(!html.includes('https://'), '同上')
  const hrefs = hrefsOf(html)
  assert.equal(hrefs.length, 2, '两个按钮')
  for (const href of hrefs) assert.ok(href.startsWith('mailto:'), `应是 mailto：${href}`)
  assert.ok(html.includes('同意（直接回信）'), '按钮文案要说明是直接回信')
  assert.ok(html.includes('拒绝（直接回信）'))
  assert.ok(text.includes(`同意 #${token}`), '纯文本里保留手打写法')
  // 开了按钮也要保留那两行大字
  assert.ok(html.includes(`>同意 #${token}<`), '大字答案不能因为开了按钮就消失')
})
check('mailto 的正文就是「同意/拒绝 #令牌」', () => {
  const token = 'a1b2c3d4'
  const { html } = buildNotification({ settings: settings({ mailButtonMode: 'reply' }), token, req: REQ })
  const bodies = hrefsOf(html).map((h) => decodeURIComponent(new URL(h).searchParams.get('body')))
  assert.deepEqual(bodies, [`同意 #${token}`, `拒绝 #${token}`])
})
check('mailto 的主题带 Re: 前缀（否则不会被认成一封回复）', () => {
  const { html } = buildNotification({ settings: settings({ mailButtonMode: 'reply' }), token: 'a1b2c3d4', req: REQ })
  for (const href of hrefsOf(html)) {
    const subject = decodeURIComponent(new URL(href).searchParams.get('subject'))
    assert.match(subject, /^Re:\s/, `主题应是回复：${subject}`)
  }
})
check('mailto 的收件人就是插件自己的收件箱', () => {
  const { html } = buildNotification({ settings: settings({ mailButtonMode: 'reply' }), token: 'a1b2c3d4', req: REQ })
  for (const href of hrefsOf(html)) {
    assert.equal(new URL(href).pathname, ADDRESS, `收件人应是 ${ADDRESS}`)
  }
})
check('buildReplyMailto 不会重复加 Re:', () => {
  const once = buildReplyMailto({ to: ADDRESS, subject: 'Re: X', body: '同意 #a' })
  assert.match(decodeURIComponent(new URL(once).searchParams.get('subject')), /^Re:\sX$/)
})

// 纯文字形态才是默认路径，所以这里钉的是「照正文手打/粘贴」这条链路：
// 一个只有「同意 #令牌」这一行的回复，必须能被认领。
console.log('\n默认形态真的能被认领（关键）')
check('正文只写「同意 #令牌」那一行 → 判为 allow', () => {
  const token = 'a1b2c3d4'
  const { text } = buildNotification({ settings: settings(), token, req: REQ })
  // 模拟用户从邮件正文里整行复制出来的那一行
  const line = text.split('\n').find((row) => row.startsWith('同意 #'))
  assert.equal(line, `同意 #${token}`, '正文里要能整行摘出这句')
  const raw = buildMail({ from: OWNER, to: ADDRESS, subject: `Re: [DSH 审批] #${token} 需要你批准：bash`, text: line, messageId: '<r1@163.com>' }).replace(/\r\n/g, '\n')
  const { headerText, body: bodyText } = splitMessage(raw)
  assert.ok(screenHeaders(headerText, { address: ADDRESS, allowFrom: [OWNER] }) !== null, '要过筛子')
  const decision = readDecision({ headerText, bodyText, tokens: [token] })
  assert.equal(decision.token, token)
  assert.equal(decision.decision, 'allow')
})
check('正文只写「拒绝 #令牌」那一行 → 判为 deny', () => {
  const token = 'a1b2c3d4'
  const { text } = buildNotification({ settings: settings(), token, req: REQ })
  const line = text.split('\n').find((row) => row.startsWith('拒绝 #'))
  const raw = buildMail({ from: OWNER, to: ADDRESS, subject: `Re: [DSH 审批] #${token} 需要你批准：bash`, text: line, messageId: '<r2@163.com>' }).replace(/\r\n/g, '\n')
  const { headerText, body: bodyText } = splitMessage(raw)
  const decision = readDecision({ headerText, bodyText, tokens: [token] })
  assert.equal(decision.decision, 'deny')
})
check('reply 形态发的信 → screenHeaders 放行 → readDecision 判为 allow', () => {
  const token = 'a1b2c3d4'
  const { html } = buildNotification({ settings: settings({ mailButtonMode: 'reply' }), token, req: REQ })
  const allowHref = hrefsOf(html).find((h) => decodeURIComponent(new URL(h).searchParams.get('body')).startsWith('同意'))
  assert.ok(allowHref !== undefined, '要有同意按钮')
  const subject = decodeURIComponent(new URL(allowHref).searchParams.get('subject'))
  const body = decodeURIComponent(new URL(allowHref).searchParams.get('body'))
  const raw = buildMail({ from: OWNER, to: ADDRESS, subject, text: body, messageId: '<x@163.com>' }).replace(/\r\n/g, '\n')
  const { headerText, body: bodyText } = splitMessage(raw)
  assert.ok(screenHeaders(headerText, { address: ADDRESS, allowFrom: [OWNER] }) !== null, '这封信必须过筛子')
  const decision = readDecision({ headerText, bodyText, tokens: [token] })
  assert.equal(decision.token, token)
  assert.equal(decision.decision, 'allow')
})

console.log('\n邮件按钮 · copy 形态（旧：打开网页复制）')
check('copy 形态的两个按钮指向带签名的链接', () => {
  const token = 'a1b2c3d4'
  const { html, text } = buildNotification({
    settings: settings({ mailButtonMode: 'copy' }),
    token,
    req: REQ,
    buttons: { allowUrl: 'http://10.0.0.5:8080/a/a1b2c3d4/allow?s=SIGA', denyUrl: 'http://10.0.0.5:8080/a/a1b2c3d4/deny?s=SIGD' },
  })
  assert.ok(html.includes('/a/a1b2c3d4/allow?s=SIGA'), 'HTML 里要有同意链接')
  assert.ok(html.includes('/a/a1b2c3d4/deny?s=SIGD'), 'HTML 里要有拒绝链接')
  assert.ok(html.includes('复制「同意」'), '按钮文案应是「复制」')
  assert.ok(html.includes('复制「拒绝」'), '拒绝按钮同理')
  assert.ok(!html.includes('同意这一次'), '不该再有一键同意的措辞')
  assert.ok(html.includes('不会'), '要明说按钮不会替你批准')
  assert.ok(text.includes(`同意 #${token}`), '纯文本里保留手打写法')
})
check('copy 形态但服务没起来 → 退化成只有手打写法（不出现按钮块）', () => {
  const { html } = buildNotification({
    settings: settings({ mailButtonMode: 'copy' }),
    token: 'a1b2c3d4',
    req: REQ,
    buttons: null,
  })
  assert.ok(!html.includes('<table cellpadding="0"'), '不该有按钮块')
  assert.ok(html.includes('同意 #a1b2c3d4'), '手打写法必须在')
})
check('COPY_HINT 是一句可用的话（被 notify 引用，空字符串会让提示残缺）', () => {
  assert.equal(typeof COPY_HINT, 'string')
  assert.ok(COPY_HINT.length > 8)
})

console.log('\n复制页服务 · 行为（核心：点击不结算）')
await checkAsync('GET 复制页：显示那行字，且不产生任何副作用', async () => {
  const { buttons } = await hub()
  try {
    buttons.attach('tok00001', { actions: ['allow', 'deny'], describe: () => '工具 bash' })
    const response = await get(buttons.urlFor('tok00001', 'allow'))
    assert.equal(response.status, 200)
    const html = await response.text()
    assert.ok(html.includes('同意 #tok00001'), '页面上要有要复制的那行字')
    assert.ok(html.includes('复制'), '要有复制按钮')
    assert.ok(html.includes('不会'), '要说明不会替你批准')
    assert.ok(html.includes('工具 bash'), '要显示这是哪个请求')
    // 关键：令牌还在，说明这一跳没有消费它
    assert.ok(buttons.has('tok00001'), '打开复制页绝不能消费令牌')
  } finally {
    await buttons.close()
  }
})

await checkAsync('GET 十次也不结算（扫描器预取 / 反复打开都无害）', async () => {
  const { buttons } = await hub()
  try {
    buttons.attach('tok00002', { actions: ['allow', 'deny'] })
    const url = buttons.urlFor('tok00002', 'allow')
    for (let i = 0; i < 10; i += 1) {
      assert.equal((await get(url)).status, 200, `第 ${i + 1} 次应是 200`)
    }
    assert.ok(buttons.has('tok00002'), '十次打开后令牌必须还在')
  } finally {
    await buttons.close()
  }
})

await checkAsync('拒绝页复制的是「拒绝 #令牌」，不是「同意」', async () => {
  const { buttons } = await hub()
  try {
    buttons.attach('tok00003', { actions: ['allow', 'deny'] })
    const html = await (await get(buttons.urlFor('tok00003', 'deny'))).text()
    assert.ok(html.includes('拒绝 #tok00003'), '拒绝页要复制拒绝')
    assert.ok(!html.includes('同意 #tok00003'), '拒绝页不该出现同意那行')
  } finally {
    await buttons.close()
  }
})

await checkAsync('POST / PUT / DELETE 一律 405（本服务没有任何写操作）', async () => {
  const { buttons } = await hub()
  try {
    buttons.attach('tok00004', { actions: ['allow', 'deny'] })
    const url = buttons.urlFor('tok00004', 'allow').split('?')[0]
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const response = await get(url, { method })
      assert.equal(response.status, 405, `${method} 应被拒`)
    }
    assert.ok(buttons.has('tok00004'), '被拒的写请求不能影响令牌')
  } finally {
    await buttons.close()
  }
})

await checkAsync('签名不对 → 403，且不透露内容', async () => {
  const { buttons } = await hub()
  try {
    buttons.attach('tok00005', { actions: ['allow', 'deny'] })
    const bad = buttons.urlFor('tok00005', 'allow').replace(/s=[0-9a-f]{32}/, `s=${'0'.repeat(32)}`)
    const response = await get(bad)
    assert.equal(response.status, 403)
    const html = await response.text()
    assert.ok(!html.includes('同意 #tok00005'), '签名不对就不该显示可复制的内容')
    assert.ok(buttons.has('tok00005'))
  } finally {
    await buttons.close()
  }
})

await checkAsync('令牌不在（请求已结算 / 重启过）→ 410，并说明复制也没用', async () => {
  const { buttons } = await hub()
  try {
    const response = await get(`${buttons.baseUrl()}/a/deadbeef/allow?s=${'a'.repeat(32)}`)
    assert.equal(response.status, 410)
    const html = await response.text()
    assert.ok(html.includes('已经处理过'), '要说清为什么打不开')
    assert.ok(!html.includes('同意 #deadbeef'), '过期的链接不该给出可复制内容')
  } finally {
    await buttons.close()
  }
})

await checkAsync('detach 之后链接立刻失效（请求结束就不该再给复制内容）', async () => {
  const { buttons } = await hub()
  try {
    buttons.attach('tok00006', { actions: ['allow', 'deny'] })
    const url = buttons.urlFor('tok00006', 'allow')
    assert.equal((await get(url)).status, 200)
    buttons.detach('tok00006')
    assert.equal((await get(url)).status, 410, 'detach 后必须 410')
  } finally {
    await buttons.close()
  }
})

await checkAsync('不允许的动作 → 400', async () => {
  const { buttons } = await hub()
  try {
    buttons.attach('tok00007', { actions: ['allow'] })
    assert.equal((await get(buttons.urlFor('tok00007', 'deny'))).status, 400)
    assert.ok(buttons.has('tok00007'))
  } finally {
    await buttons.close()
  }
})

await checkAsync('首页不泄露任何待办', async () => {
  const { buttons } = await hub()
  try {
    buttons.attach('tok00008', { actions: ['allow', 'deny'] })
    const html = await (await get(buttons.baseUrl())).text()
    assert.ok(!html.includes('tok00008'), '首页不能列出令牌')
    assert.ok(html.includes('复制'))
  } finally {
    await buttons.close()
  }
})

await checkAsync('其他路径 → 400', async () => {
  const { buttons } = await hub()
  try {
    assert.equal((await get(`${buttons.baseUrl()}/nope`)).status, 400)
    assert.equal((await get(`${buttons.baseUrl()}/a/tok/allow/extra`)).status, 400)
  } finally {
    await buttons.close()
  }
})

console.log('\n与 answerer 打通 · 默认 off 形态（纯文字）')
await checkAsync('默认形态：不起按钮服务、邮件里零链接、只有两行大字', async () => {
  const { buttons } = await hub()
  const sent = []
  const answerer = createAnswerer({
    settings: settings({ buttonHost: '127.0.0.1' }),
    deps: {
      sendMail: async (options) => { sent.push(options); return { messageId: options.messageId } },
      createWatcher: () => ({ poll: async () => [], close: async () => {} }),
      log: () => {},
      auditFile: '',
      buttons,
    },
  })
  try {
    const answer = answerer.handle(REQ, () => new Promise(() => {}))
    void answer.catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 80))
    const tokens = answerer.pendingTokens()
    assert.equal(tokens.length, 1)
    assert.equal(buttons.has(tokens[0]), false, '默认形态不该把令牌登记到复制服务')
    assert.ok(!sent[0].html.includes('<a '), '邮件里不该有任何链接')
    assert.ok(!sent[0].html.includes('mailto:'), '也不该有 mailto')
    assert.ok(sent[0].html.includes(`>同意 #` + tokens[0] + `<`), '要有那行大字')
  } finally {
    await buttons.close()
  }
})

console.log('\n与 answerer 打通 · copy 形态（旧）')
await checkAsync('点开复制页之后，请求仍在等待（没有被悄悄批掉）', async () => {
  const { buttons } = await hub()
  const answerer = createAnswerer({
    settings: settings({ buttonHost: '127.0.0.1', mailButtonMode: 'copy' }),
    deps: {
      sendMail: async () => ({ messageId: '<m@163.com>' }),
      createWatcher: () => ({ poll: async () => [], close: async () => {} }),
      log: () => {},
      auditFile: '',
      buttons,
    },
  })
  try {
    let settled = false
    const answer = answerer.handle(REQ, () => new Promise(() => {}))
    void answer.then(() => { settled = true }, () => { settled = true })

    await new Promise((resolve) => setTimeout(resolve, 60))
    const token = answerer.pendingTokens()[0]
    assert.ok(token !== undefined, '应有一个待办令牌')

    // 打开同意页、再打开拒绝页 —— 都不该让请求结束
    assert.equal((await get(buttons.urlFor(token, 'allow'))).status, 200)
    assert.equal((await get(buttons.urlFor(token, 'deny'))).status, 200)
    await new Promise((resolve) => setTimeout(resolve, 120))

    assert.equal(settled, false, '打开复制页绝不能结算请求')
    assert.deepEqual(answerer.pendingTokens(), [token], '请求必须还在待办里')
    await answerer.stop()
    void answer.catch(() => {})
  } finally {
    await buttons.close()
  }
})

await checkAsync('copy 形态：邮件里给的链接就是当前活着的令牌（能打开出复制页）', async () => {
  const { buttons } = await hub()
  const sent = []
  const answerer = createAnswerer({
    settings: settings({ buttonHost: '127.0.0.1', mailButtonMode: 'copy' }),
    deps: {
      sendMail: async (options) => { sent.push(options); return { messageId: options.messageId } },
      createWatcher: () => ({ poll: async () => [], close: async () => {} }),
      log: () => {},
      auditFile: '',
      buttons,
    },
  })
  try {
    const answer = answerer.handle(REQ, () => new Promise(() => {}))
    void answer.catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 80))

    assert.equal(sent.length, 1, '应该发出一封信')
    const hrefs = hrefsOf(sent[0].html)
    assert.equal(hrefs.length, 2, '两个按钮')
    for (const href of hrefs) {
      const response = await get(href)
      assert.equal(response.status, 200, `邮件里的链接应可用：${href}`)
      const html = await response.text()
      assert.ok(html.includes('复制'), '应是复制页')
    }
    assert.equal(answerer.pendingTokens().length, 1, '打开按钮后请求应仍在等待')
    await answerer.stop()
  } finally {
    await buttons.close()
  }
})

await checkAsync('copy 形态：服务没起来（端口被占）→ usable=false，邮件里只有手打写法', async () => {
  const { createServer } = await import('node:http')
  const squatter = createServer()
  await new Promise((resolve) => squatter.listen(0, '127.0.0.1', resolve))
  const takenPort = squatter.address().port
  const logs = []
  const buttons = createButtonHub({
    settings: settings({ buttonHost: '127.0.0.1', buttonPort: takenPort, mailButtonMode: 'copy' }),
    log: (m) => logs.push(m),
  })
  try {
    await buttons.ready()
    assert.equal(buttons.usable(), false, '端口被占就应标记为不可用')
    assert.ok(logs.some((m) => m.includes('按钮服务起不来')), `应记一条告警：${logs.join(' | ')}`)

    const sent = []
    const answerer = createAnswerer({
      settings: settings({ buttonHost: '127.0.0.1', buttonPort: takenPort, mailButtonMode: 'copy' }),
      deps: {
        sendMail: async (options) => { sent.push(options); return { messageId: options.messageId } },
        createWatcher: () => ({ poll: async () => [], close: async () => {} }),
        log: () => {},
        auditFile: '',
        buttons,
      },
    })
    const answer = answerer.handle(REQ, () => new Promise(() => {}))
    void answer.catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 80))
    await answerer.stop()
    assert.equal(sent.length, 1, '邮件还是要发出去')
    assert.ok(sent[0].html.includes('同意 #'), '手打写法必须在')
    assert.ok(!sent[0].html.includes('/a/'), '不该出现按钮链接')
  } finally {
    await buttons.close()
    await new Promise((resolve) => squatter.close(resolve))
  }
})

await checkAsync("mailButtonMode: 'off' → 完全不碰按钮服务，邮件里也没有按钮", async () => {
  const { buttons } = await hub()
  const sent = []
  const answerer = createAnswerer({
    settings: settings({ mailButtonMode: 'off', buttonHost: '127.0.0.1' }),
    deps: {
      sendMail: async (options) => { sent.push(options); return { messageId: options.messageId } },
      createWatcher: () => ({ poll: async () => [], close: async () => {} }),
      log: () => {},
      auditFile: '',
      buttons,
    },
  })
  try {
    const answer = answerer.handle(REQ, () => new Promise(() => {}))
    void answer.catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 60))
    const tokens = answerer.pendingTokens()
    assert.equal(tokens.length, 1)
    assert.equal(buttons.has(tokens[0]), false, '关掉就不该登记到按钮服务')
    await answerer.stop()
    assert.ok(!sent[0].html.includes('复制「同意」'), '不该有按钮')
    assert.ok(!sent[0].html.includes('mailto:'), '也不该有 mailto')
  } finally {
    await buttons.close()
  }
})

await checkAsync('两个待办不共用令牌，各自的复制页只给自己那行字（copy 形态）', async () => {
  const { buttons } = await hub()
  const answerer = createAnswerer({
    settings: settings({ buttonHost: '127.0.0.1', mailButtonMode: 'copy' }),
    deps: {
      sendMail: async (options) => ({ messageId: options.messageId }),
      createWatcher: () => ({ poll: async () => [], close: async () => {} }),
      log: () => {},
      auditFile: '',
      buttons,
    },
  })
  try {
    const a = answerer.handle(REQ, () => new Promise(() => {}))
    const b = answerer.handle({ ...REQ, callId: 'c2', reason: 'b' }, () => new Promise(() => {}))
    void a.catch(() => {})
    void b.catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 80))
    const tokens = answerer.pendingTokens()
    assert.equal(new Set(tokens).size, tokens.length, '两个待办不能共用令牌')
    const htmlA = await (await get(buttons.urlFor(tokens[0], 'allow'))).text()
    const htmlB = await (await get(buttons.urlFor(tokens[1], 'allow'))).text()
    assert.ok(htmlA.includes(`同意 #${tokens[0]}`))
    assert.ok(htmlB.includes(`同意 #${tokens[1]}`))
    assert.ok(!htmlA.includes(`同意 #${tokens[1]}`), 'A 的页面不能出现 B 的令牌')
    assert.equal(answerer.pendingTokens().length, 2, '两个都还在等')
    await answerer.stop()
  } finally {
    await buttons.close()
  }
})

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
if (fail > 0) process.exitCode = 1
else console.log('全部通过')
