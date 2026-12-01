// 邮件里的按钮：点一下 → 把「同意 #令牌」或「拒绝 #令牌」复制到剪贴板。
//
// 设计取向（2026-11-26 改）：
//   以前这里是「点一下就直接结算放行」。问题在于邮件里的链接只能是 GET，而 163 / QQ /
//   企业邮箱都会预取正文链接做安全扫描 —— 那等于把每次提权都自动批了。所以后来加了
//   一串确认页 / 签名 / POST 来兜。
//   现在干脆换成「点击只复制文本」：**整条链路上没有任何副作用**。
//   点错、被扫描器预取、链接进了别人的手，后果都只是「一段文字被复制到某个浏览器」，
//   不会动任何审批状态。真正的结论仍然由你把它粘进回信、发出、走 IMAP 认领 —— 与原来
//   手打回信完全同一条路径，只是省了打字。
//
// 因此这里没有 POST、没有结算、没有 confirm 模式：页面只做两件事 —— 显示要复制的那行字，
// 以及尽力把它放进剪贴板。
//
// 剪贴板在局域网 HTTP 下是不保证可用的（navigator.clipboard 要求安全上下文）：
//   有 navigator.clipboard 且是安全上下文 → 用它；
//   否则退回 document.execCommand('copy')（HTTP 下的老路，多数手机浏览器仍支持）；
//   两条都失败 → 页面上那行字本身是可长按选中的，并明确告诉你长按复制。
// 也就是说：复制可能失败，但这页永远能让你把字拿到手。
import { createServer } from 'node:http'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { networkInterfaces } from 'node:os'

/** 支持的动作。 */
export const BUTTON_ACTIONS = ['allow', 'deny']

/** 动作 → 要复制的那行字。与 decision.mjs 认的回信格式一致。 */
const COPY_TEXT = { allow: '同意', deny: '拒绝' }

/** 邮件正文里引用的一句提示（notify.mjs 用，保持两处措辞一致）。 */
export const COPY_HINT = '手机不在同一网络时按钮打不开，直接用正文里的写法手打即可。'

/** 取本机局域网 IPv4 —— 手机在同一 WiFi 下就靠它访问。 */
function lanAddress() {
  for (const list of Object.values(networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.family === 'IPv4' && item.internal === false) return item.address
    }
  }
  return '127.0.0.1'
}

function escapeHtml(text) {
  return String(text ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char])
}

const STYLE = `
  :root{color-scheme:light dark}
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;
       background:#f5f6f8;color:#1b1c1f;
       font:16px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif}
  .card{width:100%;max-width:440px;background:#fff;border-radius:18px;padding:26px 24px;
        box-shadow:0 12px 40px rgba(16,18,27,.10)}
  .tag{margin:0 0 8px;font-size:12px;letter-spacing:.12em;text-transform:uppercase;color:#8a8f98}
  h1{margin:0 0 16px;font-size:20px;line-height:1.35;font-weight:700}
  .copybox{margin:0 0 14px;padding:18px 16px;border-radius:14px;background:#f0f3f6;
           border:1px dashed #c8ced8;text-align:center}
  .copytext{width:100%;border:0;background:transparent;resize:none;text-align:center;
            font:700 24px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;color:#1b1c1f}
  .copytext:focus{outline:none}
  button{display:block;width:100%;border:0;border-radius:13px;padding:16px 18px;
         font-size:17px;font-weight:700;color:#fff;cursor:pointer;
         -webkit-tap-highlight-color:transparent;transition:transform .06s,filter .15s}
  button:active{transform:scale(.985);filter:brightness(.95)}
  .primary{background:#1f7a4d}
  .danger{background:#b4362f}
  .status{margin:14px 0 0;font-size:14px;font-weight:600;text-align:center;min-height:1.4em}
  .status.ok{color:#1f7a4d}
  .status.warn{color:#b4802f}
  .hint{margin:14px 0 0;font-size:12px;line-height:1.7;color:#8a8f98}
  .result{font-size:42px;line-height:1;margin:0 0 12px;text-align:center}
  .result.ok{color:#1f7a4d}.result.bad{color:#b4362f}.result.plain{color:#8a8f98}
  .meta{margin:0;padding:12px 14px;border-radius:12px;background:#f5f6f8;
        font-size:13px;line-height:1.7;color:#5b6069}
  @media (prefers-color-scheme:dark){
    body{background:#131417;color:#e8eaed}
    .card{background:#1c1e22;box-shadow:0 12px 40px rgba(0,0,0,.5)}
    .copybox{background:#24272c;border-color:#39404a}
    .copytext{color:#e8eaed}
    .meta{background:#24272c;color:#a8adb7}
  }
`

const HEAD = `<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex,nofollow">`

function shell({ title, body }) {
  return `<!doctype html>
<html lang="zh-CN"><head>
${HEAD}
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head><body>
<main class="card">
${body}
</main>
</body></html>`
}

/**
 * 复制页。把要复制的那行字放在一个只读 textarea 里（长按可选中），
 * 并在加载时尽力自动复制一次；失败就明确请用户点按钮或长按。
 * @param options.text - 要复制的文字（如「同意 #a1b2c3d4」）。
 * @param options.tone - 'primary' | 'danger'，按钮配色。
 * @param options.describe - 这个请求是什么（工具名之类）。
 */
function copyPage({ text, tone, describe }) {
  const json = JSON.stringify(text)
  return shell({
    title: `复制「${text}」`,
    body: `<p class="tag">DSH 审批</p>
<h1>点一下复制，然后粘进回信发出</h1>
<div class="copybox">
  <textarea class="copytext" id="t" readonly rows="1" spellcheck="false" autocomplete="off">${escapeHtml(text)}</textarea>
</div>
<button class="${tone}" id="btn" type="button">复制「${escapeHtml(text)}」</button>
<p class="status" id="s"></p>
<p class="hint">
  这页只负责复制，<b>不会</b>替你批准或拒绝任何东西 —— 结论要你把上面那行字粘进邮件、发出来才算数。
  ${describe === '' ? '' : `<br><span style="color:#a0a5ae">${escapeHtml(describe)}</span>`}
</p>
<script>
(function(){
  var TEXT = ${json};
  var box = document.getElementById('t');
  var btn = document.getElementById('btn');
  var status = document.getElementById('s');

  function say(message, kind){
    status.textContent = message;
    status.className = 'status ' + kind;
  }

  function selectAll(){
    try { box.focus(); box.select(); box.setSelectionRange(0, box.value.length); } catch (e) {}
  }

  // 老路：HTTP 下也能用，但必须在用户手势或能选中时才稳。
  function legacyCopy(){
    selectAll();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    return ok;
  }

  function copy(){
    // 新路要求安全上下文（https 或 localhost）；局域网 http 下没有它。
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(TEXT).then(function(){
        say('已复制到剪贴板', 'ok');
      }).catch(function(){
        if (legacyCopy()) say('已复制到剪贴板', 'ok');
        else { selectAll(); say('复制失败：长按上面那行字手动复制', 'warn'); }
      });
      return;
    }
    if (legacyCopy()) { say('已复制到剪贴板', 'ok'); return; }
    selectAll();
    say('复制失败：长按上面那行字手动复制', 'warn');
  }

  btn.addEventListener('click', copy);

  // 进页面就试一次：多数浏览器在页面加载时 execCommand 仍会成功；
  // 不成功就静默降级成「请点按钮」，不弹任何报错吓人。
  try {
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(TEXT).then(function(){ say('已复制到剪贴板', 'ok'); }, function(){ legacyCopy(); });
    } else if (legacyCopy()) {
      say('已复制到剪贴板', 'ok');
    }
  } catch (e) { /* 静默 */ }
})();
</script>`,
  })
}

function messagePage({ title, result, tone, meta }) {
  return shell({
    title,
    body: `<p class="tag">DSH 审批</p>
<h1>${escapeHtml(title)}</h1>
<p class="result ${tone}">${result}</p>
<p class="meta">${escapeHtml(meta)}</p>`,
  })
}

/**
 * 造一个按钮服务（只负责「把文本送到你的剪贴板」，不结算任何请求）。
 * @param options.settings - readSettings() 的产物（用 button* 那几个字段）。
 * @param options.log - 告警输出。
 */
export function createButtonHub({ settings, log = () => {} }) {
  const secret = randomBytes(32)
  /** token → { actions, describe } —— 只用来判断「这个链接还对应一个活着的请求」 */
  const entries = new Map()
  let server = null
  let port = 0
  let usable = false

  function signature(token, action) {
    return createHmac('sha256', secret).update(`${token}.${action}`).digest('hex').slice(0, 32)
  }

  function verify(token, action, given) {
    if (typeof given !== 'string' || given.length !== 32) return false
    const expected = Buffer.from(signature(token, action), 'utf8')
    const actual = Buffer.from(given, 'utf8')
    return expected.length === actual.length && timingSafeEqual(expected, actual)
  }

  /** 链接前缀。配了 buttonBaseUrl 就用它（隧道 / DDNS），否则按监听地址推。 */
  function baseUrl() {
    const configured = String(settings.buttonBaseUrl ?? '').trim().replace(/\/+$/, '')
    if (configured !== '') return configured
    // 只监听回环时，链接也得写回环 —— 写局域网 IP 自己都连不上。
    const host = String(settings.buttonHost ?? '').trim()
    if (host === '127.0.0.1' || host === 'localhost' || host === '::1') return `http://127.0.0.1:${port}`
    return `http://${lanAddress()}:${port}`
  }

  /** 某个令牌某个动作的完整链接；服务还没起来就返回 null（邮件里就不放按钮）。 */
  function urlFor(token, action) {
    if (!usable) return null
    return `${baseUrl()}/a/${encodeURIComponent(token)}/${action}?s=${signature(token, action)}`
  }

  /**
   * 登记一个待办。令牌已被占用时返回 false（调用方应该换一个令牌）。
   * @param token - 一次性令牌。
   * @param entry.actions - 给哪些动作出按钮（如 ['allow','deny']）。
   * @param entry.describe - () => string，页面上「这是哪个请求」那一行。
   */
  function attach(token, entry) {
    if (entries.has(token)) return false
    entries.set(token, entry)
    return true
  }

  function detach(token) {
    entries.delete(token)
  }

  function has(token) {
    return entries.has(token)
  }

  function send(response, status, html) {
    response.writeHead(status, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store, max-age=0',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
    })
    response.end(html)
  }

  const ready = new Promise((resolve) => {
    server = createServer(async (request, response) => {
      let url
      try {
        url = new URL(request.url ?? '/', 'http://placeholder')
      } catch {
        send(response, 400, messagePage({ title: '地址无法解析', result: '&#183;', tone: 'plain', meta: '这个链接不完整。' }))
        return
      }

      // 复制页不需要 POST；任何写方法一律拒绝（本服务没有任何会改状态的操作）。
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405, { Allow: 'GET, HEAD' })
        response.end()
        return
      }

      const parts = url.pathname.split('/').filter((piece) => piece !== '')

      // 首页：不列任何待办，只说这是个什么服务。避免端点成为信息面。
      if (parts.length === 0) {
        send(response, 200, messagePage({
          title: '这是 DSH 的审批复制按钮服务',
          result: '&#183;',
          tone: 'plain',
          meta: '它只做一件事：把审批邮件里那行「同意 / 拒绝 #令牌」复制到你的剪贴板。直接打开本页不会做任何事，也不会改变任何审批状态。',
        }))
        return
      }

      if (parts.length !== 3 || parts[0] !== 'a') {
        send(response, 400, messagePage({ title: '地址不对', result: '&#183;', tone: 'plain', meta: '这个链接不是审批邮件里的按钮地址。' }))
        return
      }

      let token
      try {
        token = decodeURIComponent(parts[1])
      } catch {
        send(response, 400, messagePage({ title: '令牌无法解析', result: '&#183;', tone: 'plain', meta: '这个链接可能被邮件客户端改写过。' }))
        return
      }
      const action = parts[2]
      if (!BUTTON_ACTIONS.includes(action)) {
        send(response, 400, messagePage({ title: '不认识这个动作', result: '&#183;', tone: 'plain', meta: `地址里的动作 ${action} 不是 allow / deny。` }))
        return
      }

      const entry = entries.get(token)
      // 令牌不在（请求已结算、已超时、或 DSH 重启过）→ 这一行字已经没用了，别让人白复制。
      if (entry === undefined) {
        send(response, 410, messagePage({
          title: '这个请求已经处理过了',
          result: '&#183;',
          tone: 'plain',
          meta: '可能是你已经批过 / 拒过、在界面上点过、或者这个请求已经超时或被中止。这时再复制那行字发出去也没用了 —— 复制了也不会被认领。',
        }))
        return
      }

      if (Array.isArray(entry.actions) && !entry.actions.includes(action)) {
        send(response, 400, messagePage({
          title: '这个请求不接受这个动作',
          result: '&#183;',
          tone: 'plain',
          meta: `这一封只给了 ${entry.actions.join(' / ')} 的按钮。`,
        }))
        return
      }

      if (!verify(token, action, url.searchParams.get('s') ?? '')) {
        send(response, 403, messagePage({
          title: '链接无效',
          result: '&#10005;',
          tone: 'bad',
          meta: '链接签名对不上 —— 可能被邮件客户端改写或截断了，也可能 DSH 重启过（重启后旧链接一律作废）。回到原邮件用正文里的写法手打一遍即可。',
        }))
        return
      }

      const text = `${COPY_TEXT[action]} #${token}`
      log(`复制页被打开：#${token} ${COPY_TEXT[action]}（只复制文本，不结算）`)
      send(response, 200, copyPage({
        text,
        tone: action === 'allow' ? 'primary' : 'danger',
        describe: entry.describe === undefined ? '' : String(entry.describe() ?? ''),
      }))
    })

    server.once('error', (error) => {
      usable = false
      log(`按钮服务起不来（邮件里将不显示复制按钮，正文里的手打写法不受影响）：${error?.message ?? error}`)
      resolve()
    })

    server.listen(Number(settings.buttonPort) || 0, String(settings.buttonHost || '0.0.0.0'), () => {
      const address = server.address()
      port = typeof address === 'object' && address !== null ? address.port : 0
      usable = true
      log(`复制按钮服务已就绪：${baseUrl()}`)
      resolve()
    })
    server.unref?.()
  })

  async function close() {
    entries.clear()
    if (server === null) return
    await new Promise((resolve) => server.close(resolve))
    server = null
    usable = false
  }

  return {
    ready: () => ready,
    usable: () => usable,
    baseUrl,
    urlFor,
    attach,
    detach,
    has,
    close,
  }
}
