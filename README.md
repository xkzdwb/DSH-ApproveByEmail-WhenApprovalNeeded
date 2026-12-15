# DSH-ApproveByEmail-WhenApprovalNeeded

给 [DeepSeek Harness](https://github.com/deepseek-ai)（DSH）加一条**邮件通道**：需要审批、需要你选选项、
任务跑完，全都在邮件里处理 —— 人不在电脑前也不会卡住。

插件 id `approval-email`。两条**应答通道**（审批 / 提问）共用一个邮箱与一套一次性令牌，
再加两条**按时间接力的提醒**（任务结束通知 / 邮件待命）：

- **审批**（`approval/request`）：需要你批准敏感操作时**先弹界面卡，30 秒没人动才发邮件**，回「同意 / 拒绝」即可放行或驳回。
- **提问**（`user-questions/request`）：AI 给出选项让你选时同样先弹卡，30 秒没动才发邮件，回「1. 2」这样的行就能作答。
- **任务结束**（`session/event` 的 `turn/end`）：每个任务收尾时发一封完成邮件，含会话名称（带最初开始时间）、
  最后一次对话答复、附件文件名；**交付文件恰好 1–2 个时随信附上本体**（其余只列名字）。
- **邮件待命**（完成邮件发出后 30 分钟）：这段时间里回邮件，内容会被当成一句话输入投回那个会话，
  于是任务接着跑；30 分钟没回就收摊。

- 给 DSH 用：插件挂在两个瀑布的最外层，是**应答者**而不是工具；它不注册任何模型可见的工具。
- 自己用：`node tools/probe-mail.mjs --send --watch 300` 一条命令验证整条链路。
- **零依赖**：只用 Node 内置模块（`node:net` / `node:tls` / `node:crypto`），SMTP 与 IMAP 都是手写的。

> ⚠️ **先读这句**：这个插件等于把「审批放行」的能力搬到邮箱上 —— **谁拿到这个邮箱，谁就能放行本机的操作**。
> 请用专门的邮箱、开二次验证，授权码只放在 `secrets.json`（已在 `.gitignore` 里）。详见 [安全边界](#6-安全边界)。

---

## 0. 快速开始

```bash
git clone <本仓库地址> DSH-ApproveByEmail-WhenApprovalNeeded
cd DSH-ApproveByEmail-WhenApprovalNeeded
cp secrets.example.json secrets.json   # 填自己的授权码与邮箱
npm test                               # 94 项离线回归：不联网、不需要邮箱
npm run test:buttons                   # 41 项按钮形态回归
```

然后把插件挂到 profile 上（见 [3. 装进 DSH](#3-装进-dsh)），重启 DSH。
`name:` / `secretsFile:` 要写**你 clone 下来的绝对路径**。

---

---

## 1. 它做什么、不做什么

| 做 | 不做 |
|---|---|
| 有审批/提问时**先交给界面**，界面 `desktopFirstMs`（默认 30 秒）内没结论才发通知邮件 | 不改任何工具的执行权限 |
| 轮询收件箱，认出「是你对某次请求的回复」并解析成同意 / 拒绝 / 选项 | 不注册任何给模型用的工具，模型看不见它 |
| 界面已经点了就不发邮件（省掉一封没人要的信） | 不写入审批策略（`ask` / `never` 还是 DSH 自己管） |
| 任务（turn）结束时发完成邮件：会话名称（含最初开始时间）、最后答复、附件文件名 | 交付文件超过 2 个时不附本体，只列名字；消息里的 file/image 块没有磁盘路径，附不了 |
| 完成邮件发出后开 30 分钟待命窗口，窗口里回的邮件投回会话继续跑 | 待命期不新建会话、不绕过归档门与权限策略 |
| 邮件正文把「同意 #令牌」和「拒绝 #令牌」各自排成**一行大字**（虚线框、可整行复制），**没有任何按钮、没有任何链接** | 复制本身不产生任何结论；结论只来自你发出去的那封回信 |
| 每次请求与结论写本地审计 JSONL | 不碰会话日志里的 `approval/asked` / `approval/decided` |

用的是 DSH 自己的审批接口（`@deepseek-ai/dsh-user-approval` 的 `approval/request` 瀑布事件），
不是绕过它——所以界面弹窗、审计、策略全都照常。

## 2. 工作原理

```
模型触发需要审批的操作
  └─ ctx.approval.request()            ← DSH 的审批服务（turn 内才有效）
       └─ waterfall('approval/request') 监听顺序：
            ① 本插件（prepend，最外层）
                 ├─ 先把请求交给界面（next()）→ 卡片弹出来
                 ├─ desktopFirstMs（默认 30 秒）内界面给了结论
                 │     └─ 到此为止，**一封邮件都不发**
                 ├─ 到点还没结论 → 发通知邮件 + 轮询收件箱
                 │     你回复「同意 #令牌」→ allowed-once
                 │     你回复「拒绝 #令牌」→ rejected
                 └─ 邮件发不出去时自动退回界面
            ③ 兜底：unavailable（fail-closed）
```

**为什么必须 `prepend`**：桌面端已经有浏览器弹窗这个「最终应答者」，它会把请求整个吃掉。
不抢在最外层，邮件就永远发不出去。这也是本插件唯一需要「抢先」的地方。

**结论词表**（DSH 只认这四个）：`allowed-once`（唯一的放行）｜`rejected`｜`cancelled`｜`unavailable`。

### 桌面优先：30 秒没人动才发邮件

```
approval/request / user-questions/request 进来
  └─ startUi()：立刻 next()，请求交到浏览器（卡片弹出来，能点）
       ├─ 30 秒内 user 点了 → ui.promise 落地 → 清掉定时器 → 不发邮件
       └─ 30 秒到点仍没结论 → send()：发邮件 + 开始轮询收件箱
```

- `desktopFirstMs: 0` 就是旧行为：不交给界面，立刻发邮件（没有卡）。
- `desktopFirstMs > 0` 时界面卡一定弹出来 —— 否则这 30 秒里没人能点，等于白等。
  代价照旧：**卡片在邮件答完之后收不掉**（客户端限制，见下面「已知限制」）。
- 发信前的窗口期只占 30 秒，之后照旧是「永不超时」地等邮件（`waitMs: 0`）。
- **没有界面可点时不等**：审批瀑布的兜底回 `unavailable`、提问瀑布没有应答者时会抛错，
  两者都说明这台机器上没有可点的卡（headless、客户端没加载）。这时立刻转邮件，白等 30 秒没有意义。

### 提问通道

```
模型调用 ask_user_question
  └─ ctx.userQuestions.ask()           ← 只在 turn 内有效
       └─ waterfall('user-questions/request')：
            ① 本插件（prepend）
                 ├─ 发提问邮件 + 轮询收件箱
                 │     你回「1. 2」→ 返回 { answers: [{ id, selected: ['B 方案'] }] }
                 └─ 默认到此为止（不弹卡）
                    showQuestionCard: true 时才 next() ──→ ② 浏览器选项卡
            ③ 兜底：没有应答者 → 整个提问失败（fail-closed）
```

**为什么提问也默认不弹卡（实测推翻了「投影会收卡」的说法）**：
我一开始以为选项卡跟着会话投影走、邮件答完会自动消失 —— **真机上是错的**。源码确认了两层原因：

1. 投影只跟踪 **timed** 版 `ask_user_question`（schema 里带 `timeout`）。本机部署是阻塞式旧版
   schema（顶层只有 `questions`），`tool/call` 那步就被 `if (!fold.timed) return fold` 跳过，
   这道题从未进过投影的 `active`。
2. 更关键的是客户端 `reconcile` 的删除条件：

   ```js
   for (const card of cards.values()) {
     if (card.pending.callId === void 0 || card.pending.review !== void 0 || rows.has(card.pending.key)
         || card.hasRequest() || card.pending.hasWaterfall()) continue;   // 有活着的请求就永不删
     card.remove();
   }
   ```

   只要卡片背后还挂着那条**转发过来的请求**（`hasRequest()` / `hasWaterfall()`），就永远不删，
   投影怎么写都没用；而那条请求只有「用户自己点」或「客户端自己作答」才会结束。

结论：**卡片一旦弹出，Host 侧没有任何办法撤回**（审批卡、提问卡都一样）。
所以两者的 `showApprovalCard` / `showQuestionCard` 默认是 `false`（`desktopFirstMs: 0` 时就是纯邮件通道）。
但**桌面优先（`desktopFirstMs > 0`，默认 30 秒）本身就把卡弹出来了** —— 那是它的前提条件：
没人点才发邮件，得先有得点。所以现在的默认形态是「先弹卡等 30 秒，没人动就转邮件」，
代价是邮件答完之后卡片会留在屏幕上，需要你点一下才消失。
想彻底回到「没有卡、纯邮件」的形态，把 `desktopFirstMs` 设成 `0`。

### 任务结束通知

```
一次 turn 收尾
  └─ session/event（post-commit，fire-and-forget）
       └─ turn/end
            ├─ 跳过：subagent、parentSession 非空、forked
            └─ 异步发完成邮件：会话名称（含最初开始时间） + 最后一次答复 + 本轮附件文件名
```

为什么挂 `session/event` 而不是 `agent/turn-stopping`：后者是 **serial** 事件，turn 边界会
`await` 它 —— SMTP 一慢（或超时）就把整个任务收尾拖住。`session/event` 在日志提交后
**emit**，回调失败只记录：发信慢、发信失败都不影响任务本身。

附件文件名从三处收集（按名字去重，最多 50 个）：

1. 本轮用户消息里的 `file` / `image` 块（你发来的附件、图片）；
2. 本轮助手消息里的 `file` / `image` 块（答复里带的文件）；
3. 本轮 `present` 工具调用的 `files[].path` 的 basename（声明为交付物的文件）。

完成邮件默认列出本轮出现过的文件名；**交付文件恰好 1–2 个时，会直接把文件本体作为附件附上**
（只认 `present` 声明的交付物——消息里的 file/image 块没有可靠磁盘路径，附不了本体；更多/更少
都退回只列名字。单个附件默认上限 20MB、总量硬顶 25MB，读不到或超限的自动跳过只列名字，
任何情况下都不会因为附件问题弄丢整封通知）。发信失败写日志和 `task-end-failed` 审计，不重试、不阻塞。
同一轮重复的 `turn/end` 按 `会话 id + 轮次` 去重。

### 邮件待命（完成邮件发出后的 30 分钟）

```
完成邮件真的发出去了
  └─ commander.open(session)：给这个会话开一个 idleAfterMailMs（默认 30 分钟）的窗口
       ├─ 窗口内收到「本人从允许地址发来」的邮件
       │     ├─ 带待办令牌 → 不碰，交给审批/提问通道
       │     └─ 不带令牌 → 当成一句话输入：sessionController.prompt(sessionId, "[邮件指令] …")
       │           └─ 会话继续跑；这一轮收尾时又发一封完成邮件 → 窗口顺延 30 分钟
       └─ 30 分钟没有新邮件 → 关窗口、断开收信连接
```

几个刻意的边界：

- **只给顶层会话开窗口**：`subagent`、有 `parentSession` 的、`forked` 都不开，跟完成邮件一致，
  避免一次任务开出好几个窗口抢同一封邮件。
- **投递走 DSH 自己的会话服务**（`ctx.sessionController.prompt`），不是伪造日志事件：
  所以冷会话会被正常恢复，归档会话照样被拦（`ArchivedSessionGate`），权限策略一次都不绕过。
  它不是 Remote 通道，不经过 `/api` 的鉴权 —— 权限来自「谁能往这个邮箱发信」（`address` / `allowFrom`）。
- **窗口只顺延、不叠**：同一会话再次收尾就是把截止时间往后推，`windows` 里永远只有一条。
- **带令牌的邮件不在这里处理**：那是审批/提问的答复，让 answerer 先认领，免得一封信用两次。
- **投递失败只记账**：写日志与 `deliver-failed` 审计，不重试；你再发一封就是了。
- 换会话通信：正文或主题里写会话 id（`session-…`）或会话名，就投给那一个；
  都没写时，只有一个窗口在等就投给它，多个在等则投给**最近收尾**的那个。

## 3. 装进 DSH

`~/.dsh/profiles/desktop/cordis.patch.yml` 的 `insert` 列表里加一项（完整片段见
[examples/cordis.patch.snippet.yml](examples/cordis.patch.snippet.yml)）：

```yaml
    - id: approval-email
      name: "<插件目录>/src/plugin.js"
      config:
        address: sender@example.com          # 发信 + 收回复的邮箱账号
        to: approver@example.com             # 收通知的邮箱（回复会回到 address）
        allowFrom:                         # 谁有资格审批（默认只认 address）
          - approver@example.com
        secretsFile: "<插件目录>/secrets.json"
        pollIntervalMs: 5000
        waitMs: 0
        # 桌面优先：先弹卡，界面 30 秒没人动才发邮件。0 = 关（立刻发、不弹卡）。
        desktopFirstMs: 30000
        # 显式开关（desktopFirstMs > 0 时这两个卡其实已经被隐含打开）
        showApprovalCard: false
        showQuestionCard: false
        # 任务结束发完成邮件（会话名含最初开始时间 + 最后一次答复 + 附件文件名）
        # 交付文件恰好 1–2 个时直接附上本体；想只列名字就关掉：
        notifyOnTurnEnd: true
        taskEndAttachDeliverables: true
        taskEndSubjectPrefix: "[DSH 完成]"
        # 完成邮件的发件人显示名（审批/提问邮件仍是 displayName「DSH 审批」）
        taskEndDisplayName: "DSH 完成"
        # 完成邮件之后的邮件待命：30 分钟内的回信当成一句话输入投回会话
        idleAfterMailMs: 1800000
        afterMailPromptPrefix: "[邮件指令]"
        # 邮件里的按钮：默认 off = 彻底不要按钮、不要链接，只有两行大字答案。
        # 只有显式写 reply / copy 才会出现按钮（都不推荐）。
        mailButtonMode: off
```

装成 profile 级（全局），所以**任意工作区**的会话都生效；插件文件本身放在
`<插件目录>\`。

**改完必须重启 DSH**（插件在 HOST 启动时装载）。重启后 HOST 日志里会出现：

```
[approval-email] 已挂载：sender@example.com（SMTP smtp.163.com:465，IMAP imap.163.com:993，轮询 5000ms，永不超时，桌面优先 30 秒，任务结束邮件开，邮件待命 30 分钟，审批界面卡关，提问界面卡关）
```

## 4. 配置项

| 字段 | 默认 | 说明 |
|---|---|---|
| `address` | 必填 | 发信 + 收回复的邮箱账号（IMAP 轮询它的收件箱） |
| `to` | = `address` | 通知寄给谁；「用 A 发给 B」时写 B |
| `allowFrom` | `[]` | **谁有资格审批**（白名单）；默认只认 `address`，上面的用法里要写 B |
| `secretsFile` | — | 放授权码的 JSON（`{"authCode":"..."}`）；也可直接写 `authCode` |
| `authCode` | — | 163 的**客户端授权码**，不是登录密码 |
| `user` | `address` | 登录名，一般就是邮箱地址 |
| `displayName` | `DSH 审批` | 发件人显示名 |
| `subjectPrefix` | `[DSH 审批]` | 审批邮件的主题前缀 |
| `questionSubjectPrefix` | `[DSH 提问]` | 提问邮件的主题前缀 |
| `showApprovalCard` | `false` | 审批是否同时在界面弹卡。默认关：审批卡弹出后 Host 侧没有关闭通道，邮件批完会一直留在屏幕上。设成 `true` 就是旧的「并行抢答」（卡片可能残留） |
| `showQuestionCard` | `false` | 提问是否同时在界面弹选项卡。默认关，理由同上（源码已确认：卡片背后挂着转发请求时永不删除）。设成 `true` 恢复界面选项按钮，但邮件答完卡片会留着 |
| `smtp` | `smtp.163.com:465 TLS` | `{ host, port, secure, starttls }` |
| `imap` | `imap.163.com:993 TLS` | `{ host, port, secure, mailbox }` |
| `pollIntervalMs` | `5000` | 收件箱轮询间隔 |
| `waitMs` | `0` | **0 = 永不超时**（按你的要求持续等待） |
| `desktopFirstMs` | `30000` | **桌面优先窗口**：先把请求交给界面，界面在这段时间内没给结论才发邮件。`0` = 关（立刻发邮件、不弹卡，旧行为）。`>0` 时界面卡一定会弹出来 |
| `idleAfterMailMs` | `1800000` | **邮件待命窗口**：完成邮件发出后等这么久，期间的回信当成一句话输入投回会话。`0` = 关（发完就结束） |
| `afterMailPromptPrefix` | `[邮件指令]` | 投回会话时加在正文前的标记 |
| `allowMailCommands` | `true` | 是否允许「邮件待命」把回信当命令投回会话 |
| `notifyOnly` | `false` | `true` = 只发通知，回复不作为放行依据 |
| `confirmByEmail` | `false` | 结论落地后再回一封「已处理」（默认关，免打扰） |
| `notifyOnTurnEnd` | `true` | 每个 turn 结束发一封完成邮件；子会话与 fork 不单独发 |
| `taskEndSubjectPrefix` | `[DSH 完成]` | 任务结束邮件的主题前缀 |
| `taskEndDisplayName` | `DSH 完成` | 完成邮件的发件人显示名；审批/提问邮件仍用 `displayName` |
| `taskEndMaxReplyChars` | `0` | `0` = 答复全文；`>0` 只保留前 N 字并注明已截断 |
| `taskEndAttachDeliverables` | `true` | 本轮交付文件（`present` 声明的）**恰好 1–2 个**时，把文件本体作为邮件附件附上；更多/更少都只列文件名 |
| `taskEndAttachMaxBytes` | `20971520` | 单个附件上限（字节）；超限的只列名字。`0` = 不限（仍有 25MB 总量硬顶） |
| `taskEndAttachWhitelist` | `[]` | 允许附上的扩展名（如 `[".pdf", ".docx"]`）；空 = 不限制 |
| `auditFile` | 插件目录 `audit/audit.jsonl` | 本地审计；留空即用默认路径，写绝对路径可换位置 |
| `timeZone` | `Asia/Shanghai` | 邮件里展示时间的时区 |
| `mailButtonMode` | `off` | **默认纯文字：没有任何按钮、没有任何链接。** 只有显式写 `reply`（mailto 按钮）或 `copy`（网页按钮）才会出现按钮，两种都不推荐。写错了一律当 `off` |
| `mailButtons` | `false` | 兼容旧字段，只表达「有没有按钮」。**`true` 不再能打开按钮** —— 要按钮得写 `mailButtonMode` |
| `buttonPort` | `0` | 复制按钮服务端口（**只 `copy` 形态用**）。`0` = 随机；固定端口方便做隧道映射 |
| `buttonHost` | `0.0.0.0` | `0.0.0.0` = 局域网可达（手机同 WiFi 能点）；`127.0.0.1` = 只本机（**只 `copy` 形态用**） |
| `buttonBaseUrl` | 空 | 链接前缀（隧道 / DDNS）。留空 = 自动取局域网 IP（**只 `copy` 形态用**） |

### 两种工作模式

| 模式 | 配置 | 桌面 | 邮件答完后 |
|---|---|---|---|
| **A 桌面优先**（默认） | `desktopFirstMs: 30000` | 卡片弹出来，30 秒内可点 | 卡片留在屏幕上，**点任意一项即关闭** |
| **B 纯邮件** | `desktopFirstMs: 0` | 不弹卡，没有按钮 | 无卡可残留 |

A 模式里点哪一项都不改变已经记录的结果（邮件答案先到时，界面这次提交会被丢弃），
那个点击实际上只起「关闭卡片」的作用。30 秒内点了就**一封邮件都不发**；
想彻底不要卡（也就没有 30 秒的界面机会），把 `desktopFirstMs` 设成 `0`，然后重启 DSH。

## 5. 邮件长什么样、怎么回

主题：`[DSH 审批] #a1b2c3d4 需要你批准：bash`

正文（纯文本 + HTML 双份）：

```
DSH 需要你批准一次操作。

令牌：#a1b2c3d4
工具：bash
原因：grantWrite(C:\work\...)
调用：call_abc123
会话名称：写周报（最初开始时间：2026/11/05 09:12:40）
会话：sess_xxx
工作区：C:\work\...
时间：2026-11-05 15:40:12

【怎么回】直接回复本邮件，正文写：
批准：同意 #a1b2c3d4
拒绝：拒绝 #a1b2c3d4

（整行复制「同意 #a1b2c3d4」粘贴进回信即可，同理「拒绝 #a1b2c3d4」。）
```

`会话名称` 那一行是「整个对话叫什么（最初开始时间：它什么时候开始的）」，手机上不用回头猜
这封是在替哪个会话问你。来源与完成邮件同一套：优先 DSH 的会话标题，还没生成标题时退回首条
用户消息，时间取会话头的 `createdAt`（老会话重启后也有）。两样都取不到就少这一行，
不会因为取不到而发不出去。**提问邮件同样带这一行。**

### 邮件正文里的两行答案（默认形态，没有任何按钮）

**默认就是这一种，也是目前唯一启用的形态**：HTML 那份里**没有任何按钮、没有任何链接**，
只有两行大字答案，各自独占一行、虚线框起来、等宽字体 24px：

```
要批准 → 复制这一行：

┌────────────────────────────┐
│      同意 #a1b2c3d4        │   ← 24px 粗体，长按整块选中
└────────────────────────────┘

要拒绝 → 复制这一行：

┌────────────────────────────┐
│      拒绝 #a1b2c3d4        │
└────────────────────────────┘
```

纯文本那份也一样：两行答案各自独占一行，前后各留一个空行：

```
【怎么回】直接回复本邮件，正文只写下面其中一行（整行复制，别加别的字）：

同意 #a1b2c3d4

拒绝 #a1b2c3d4
```

几个为了「好复制」专门做的细节：

- **字号 24px、等宽字体**：令牌里的 `0/o`、`1/l`、`8/B` 不容易看错。
- **各自独占一行**：长按选中不会连带勾到相邻的说明文字。
- **虚线框 + `user-select:all`**：在 iOS Safari 上长按一次就选中整块，不用拖选区。
- **框里只有那行字**：所有说明（「要批准 → 复制这一行」）都放在框**外面**，
  复制出来就是干干净净的 `同意 #a1b2c3d4`，粘进回信不用再删字。
- **前缀不进正文**：纯文本里是 `同意 #a1b2c3d4` 而不是 `批准：同意 #a1b2c3d4`，
  整行复制不会把「批准：」带进去。

#### 为什么彻底不要按钮了

按钮在邮件里只能是**超链接** —— 点它必然「打开一个东西」：要么开网页（还要求手机和电脑
在同一个 WiFi），要么拉起邮件应用。两种都不是「点一下就静默拿到那行字」，
而复制本来就只要一行字。把它排大、单独成行、框起来，反而少一层、少几个失败点。

还有一条更重要的：163 / QQ / 企业邮箱都会**预取正文里的链接做安全扫描**。
邮件里没有链接，这条攻击面就彻底不存在了。

#### 想要按钮怎么办（不推荐，默认关）

只有显式配置才会出现按钮：

| `mailButtonMode` | 邮件里的按钮 | 前提 |
|---|---|---|
| `off`（**默认**） | 没有按钮、没有链接，只有两行大字 | 无 |
| `reply` | 两个 `mailto:` 按钮，点开是一封填好的回信 | 手机上有邮件应用 |
| `copy` | 两个网页按钮，打开页面把文字送进剪贴板 | 手机与电脑同一个 WiFi |

写错了（拼错、类型不对）一律当 `off`。旧的 `mailButtons: true` **不再能打开按钮** ——
按钮是「点了会打开东西」的东西，要它得明确写出来。

`reply` 形态有个坑：`mailto:` 打开的是**新写**的信，拿不到 `In-Reply-To`，而回复的认定
（`decision.mjs` 的 `screenHeaders`）要求 `In-Reply-To` / `References` 或主题上的 `Re:`。
所以拼链接时必须**主动给主题加 `Re: `**，否则按钮看着能用、发出去却不被认领。
测试里专门钉了这一条。

#### 纯文字形态不依赖任何东西

没有按钮就意味着：**插件完全不监听端口**，不需要手机和电脑同一个网络，
不需要浏览器、不需要剪贴板权限、不需要隧道。邮件能看就能回。
#### 手机怎么点到（网络 · 只有 copy 形态需要）

`reply` 形态**完全不涉及网络** —— `mailto:` 打开的是手机上已有的邮件应用，所以下面这段
只对 `mailButtonMode: copy` 成立。

`copy` 形态的链接默认用**本机局域网 IP**（`http://<局域网IP>:<端口>/a/...`），所以手机要和电脑在
**同一个 WiFi** 下。三个相关配置：

| 字段 | 默认 | 说明 |
|---|---|---|
| `buttonPort` | `0` | `0` = 随机端口；固定成 `8787` 之类方便你做隧道映射 |
| `buttonHost` | `0.0.0.0` | 局域网可达。设 `127.0.0.1` 就只有本机能点（手机点不到） |
| `buttonBaseUrl` | 空 | 手动指定链接前缀，比如隧道域名 `https://xxx.cfargotunnel.com`；留空 = 自动取局域网 IP |

不在同一网络时：换成 `reply` 形态，或者让 `buttonPort` 固定、配一条隧道 / 端口映射，
再把它写进 `buttonBaseUrl`；或者干脆不管按钮，直接在回信里手打「同意 #令牌」。

#### 自测

```bash
node tools/try-buttons.mjs            # 发一封带「直接回信」按钮的假审批，等你按发送（默认等 15 分钟）
node tools/e2e-buttons.mjs            # 全自动：自发自收 → 开按钮页 → 证明不结算 → 回信 → 结论 → 作废（走 copy 形态）
node test/run-button-tests.mjs        # 离线回归（41 项，不联网）
```

回复规则：

| 你的回复 | 结果 |
|---|---|
| 正文含「同意 / 批准 / 通过 / 允许 / 放行 / approve / yes / ok」**且**带令牌 | `allowed-once` |
| 正文含「拒绝 / 驳回 / 不同意 / deny / no」**且**带令牌 | `rejected` |
| 只有引用原文、没说结论 | 忽略，继续等 |
| 既说同意又说拒绝 | 忽略，继续等（怕误放行） |
| 没令牌 / 令牌过期 / 发件人不对 / 不是回复 | 忽略 |

识别只看**你新写的那几句**（引用区会被砍掉），所以通知模板里印着的「同意 #令牌 / 拒绝 #令牌」
两个示例不会被当成你的意思。

### 提问邮件长什么样、怎么回

主题：`[DSH 提问] #a1b2c3d4 需要你选择：方案`

```
DSH 需要你做一个选择。

令牌：#a1b2c3d4
会话：sess_xxx
会话名称：写周报（最初开始时间：2026/11/05 09:12:40）
工作区：C:\work\...
时间：2026-11-05 15:40:12

【问题 1】方案
用哪个方案？
  1) A 方案 — 改动小
  2) B 方案 — 更彻底
【问题 2】要不要顺便补测试？
  1) 要
  2) 不要

【怎么回】直接回复本邮件，每行一题：
· 单选：`1. 2` = 第 1 题选第 2 个选项
· 多选：`1. 2,3`
· 自己写：`1. 自定义：你的文字`
· 也可以直接写选项原文：`1. 选项文字`
· 不想答某题就不写它（会记为跳过）
```

| 你的回复 | 结果 |
|---|---|
| `1. 2` | 第 1 题选第 2 个选项 |
| `1. 文档, 打包`（多选题） | 两个都选 |
| `1. 自定义：先 A 后 B` | 走「自定义」答案 |
| `1. A 方案` | 按选项原文匹配 |
| 只有一道题时直接回 `2` | 也认 |
| 没写某一题 | 该题记为跳过（`selected: []`） |
| 一题都读不出来 | 忽略，继续等（界面上的卡还在） |

答完之后：工具调用结束、答案返回。默认（`desktopFirstMs: 30000`）时卡片会留在屏幕上，
要你点一下才消失；把 `desktopFirstMs` 设成 `0` 就回到「没有卡」的纯邮件形态。

### 任务结束邮件长什么样

主题：`[DSH 完成] 写周报 任务结束`

```
DSH 的一个任务已结束。

会话名称：写周报（最初开始时间：2026/11/09 13:33:12）
会话：session-8efee44d-…
工作区：C:\work
轮次：第 3 轮
结束原因：正常完成
时间：2026/11/09 14:02:31

【最后一次对话答复】
周报已经生成，共 3 个章节，文件放在 C:\work\out\周报.docx。

【附件文件名】
（1 个交付文件已作为附件附上；其余文件只列名字）
· 输入数据.xlsx（用户附件）
· 周报.docx（交付文件，已附上）

（附件名只统计本轮出现的文件；会话名称旁是整个对话最初开始的时间）
```

说明：

- **交付文件恰好 1–2 个时直接附上本体**（邮件里能看到真的附件，手机上也能直接打开）；
  这轮有 3 个以上交付文件、或者 `taskEndAttachDeliverables: false` 时，才回到只列名字的形态。
  文件名列表还是只列本轮出现过的；最多 50 个，按名字去重。
- 没有附件时写「（无）」；本轮没有文字答复（例如全是工具调用）时写「（本轮没有文字答复）」。
- 结束原因会翻成人话：正常完成 / 已中止（含原因）/ 被阻塞 / 出错（含错误信息）/
  达到长度上限 / 被打断；`forked` 不通知（分叉不算任务完成）。
- 会话名称优先取 DSH 的会话标题；标题还没生成时用本轮/历史首条用户消息的首行兜底。
- **最初开始时间**跟在会话名称后面，指的是**整个对话**第一次开始的时间（不是本轮的时间，
  本轮时间看下面那行「时间」）。取值三级兜底：会话头 `createdAt`（重启恢复的老会话也有）
  → 首条事件的时间戳 → 都没有就写邮件发送时间，任何情况下都不会让邮件发不出去。
- 发件人显示名：完成邮件用 `taskEndDisplayName`（默认 `DSH 完成`）；审批/提问邮件仍是
  `displayName`（默认 `DSH 审批`），两类邮件在手机上一眼可分。

### 待命期的回信怎么写

完成邮件发出去之后有 30 分钟窗口，**直接回这封邮件或者新写一封**都行（窗口期不要求是回复），
正文就是你接着想说的那句话：

```
把第 3 节再展开一点，然后导出成 PDF
```

它会被加上 `[邮件指令]` 前缀投回那个会话，会话接着跑；这一轮又收尾时会再发一封完成邮件，
窗口再顺延 30 分钟 —— 直到你不再回信。

- 想投给另一个会话：正文里写上它的 id（`session-…`）或会话名。
- **同时在待命的有多个会话、你又没点名 → 直接丢弃，不投给任何一个。**
  以前的版本会「投给最近收尾的那个」，那是个 bug：它等于在猜，而猜错就是让一个不相干的
  会话按别人的指令动手。现在宁可少投一封信，也不猜（日志会写明 `ambiguous`）。
  收到 `[邮件指令]` 没反应的，多半就是这种 —— 回信时带上会话名即可。
- 带待办令牌的信（`#xxxxxxxx`）算审批/提问的答复，不会被当命令。
  **已经结算过的令牌也算**：一封「同意 #旧令牌」的回复，即使那个审批早就批过了，
  也不会被当成新命令投进会话（它是作答，不是新指令）。
- 正文会被截到 4000 字。

## 6. 安全边界

1. **只认一个发件人**：`address`（可用 `allowFrom` 加白名单）。其他地址的邮件一律忽略。
2. **一次性令牌**：每个请求随机生成，结论落地即失效，迟到的回复无人认领。
3. **不是回复就不认**：必须有 `In-Reply-To` / `References`，或主题带 `Re:` / `答复：` 等前缀；
   我们自己发出去的通知带 `X-DSH-Approval: notify`，投回同一个收件箱也不会被误当成回复。
4. **fail-closed**：邮件没回、说不清、发信失败 —— 都不会放行；发信失败时该请求自动退回界面审批。
5. **审计**：`audit/audit.jsonl` 记录 `asked / decided / unreadable / notify-failed / settled / desktop-first`，
   以及任务结束邮件的 `task-end / task-end-failed` 与待命窗口的
   `mail-command opened|extended|delivered|deliver-failed|expired`。
6. **这等于开了一条远程放行通道**：邮箱被人拿到 = 本机被放行。请给邮箱开二次验证，授权码单独保管，
   `secrets.json` 不要进任何仓库、不要发群里。
7. 授权码只写在 `secrets.json`，不进 `cordis.patch.yml`；日志里只出现掩码。
8. **任务结束邮件会把答复正文、附件文件名（以及小文件交付物）发到 `to`**。如果不希望交付文件离开本机，
   把 `taskEndAttachDeliverables` 设为 `false`（或整体 `notifyOnTurnEnd: false`）；这封邮件不参与任何放行判定，只是通知。
9. **待命窗口等于开了一条远程输入通道**：窗口期内你能发信 = 你能让那个会话继续干活。
   范围被卡在「已经存在于本机的、正在待命的顶层会话」，不新建会话、不绕过归档门与权限策略；
   不想要就把 `idleAfterMailMs` 设成 `0`，或把 `allowMailCommands` 关掉。

## 7. 排错

| 现象 | 原因与处理 |
|---|---|
| HOST 日志 `配置不可用，插件未挂载` | 缺 `authCode` 或 `address` 不合法；插件会安全地不挂载，界面审批照常 |
| 日志 `审批邮件发送失败（本请求改由界面审批）` | SMTP 不通（授权码错 / 网络 / 被限流）；界面照旧可用 |
| 日志 `任务结束邮件发送失败（忽略，不影响任务）` | SMTP 暂时不通；这封不重试、不阻塞任务，下一轮结束会再发 |
| 日志 `收信失败（下轮自动重连重试）` | IMAP 断线或登录失败；插件会一直重连 |
| `SMTP … 535 Error: authentication failed` | 授权码不对，或 163 没开 SMTP/IMAP 服务 |
| `IMAP … NO LOGIN Login error or password error` | 同上（同一把授权码） |
| 邮件根本没到 | 先看是不是被桌面优先窗口挡住了：卡片弹出来时 30 秒内点了就不会发信（日志里没有「已发出」）。再 `node tools/probe-mail.mjs --send`，看是发信还是收信的问题 |
| 回复了但 DSH 没反应 | `node tools/probe-mail.mjs --watch 300` 看它能不能认出你那封；认不出就把候选行发我 |
| 待命期回信没反应 | 看日志有没有「进入邮件待命」；没有说明完成邮件没发出去，或该会话是子会话 / 分叉。超时了就只有那 30 分钟 |

## 8. 验证状态

**离线回归：94 项全过**（`node test/run-tests.mjs`）。覆盖 MIME 编解码、
**MIME 附件（multipart/mixed、中文文件名 RFC5987、字节完整性、ASCII 名不写 filename*）**、
回复判定（同意 / 拒绝 / 不同意 / 引用隔离 / 令牌不符 / 双结论 / 主题判定）、
**提问的邮件渲染与答案解析（题号、选项原文、自定义、多选、跳题、答非所问）**、配置校验、
假 SMTP 发信、假 IMAP 增量收信（含 163 必需的 ID 命令、以及「服务端不给 UIDNEXT」的兜底）、
**任务结束通知（本轮事件切片、最后答复、附件名去重、present 交付文件、会话最初开始时间的三级兜底、交付文件 1–2 个随信附上、发件人显示名 `taskEndDisplayName`、会话名称先于会话编码的顺序钉死、子会话 / 分叉 / 开关跳过、
重复 `turn/end` 去重、邮件正文与截断）**、六条端到端（审批邮件先到、界面前点、发信失败不误放行、
仅通知模式、**提问邮件答完返回完整答案批次**、**审批默认不弹卡**），
**桌面优先（界面先答则一封不发、到点才发、没有界面可点时立刻发、`desktopFirstMs: 0` 回到旧行为）**，
**邮件待命（窗口内命令投回会话、带令牌的不抢、过期不投、子会话不开、同会话顺延、发信失败不开窗口）**，
以及一组**照抄实测邮件**的用例（见下）。

> 这一版的离线回归是**在本地 node 24 上跑的真实输出**：`通过 94 项，失败 0 项 / 全部通过`
> （另有 `node test/run-button-tests.mjs` 的 41 项，全部通过）。
> 但「待命期投递」用的是 DSH 的 `ctx.sessionController.prompt`，**真机没验过**：
> 那需要重启 DSH 后跑一次真实收尾 + 回信。下面三条真机验收是**加这个功能之前**的，
> 它们证明的是审批 / 提问 / 完成邮件那三条老链路，不包含新加的两条时间窗。

**真机验收 ①（命令行直连，2026-11-05，sender@example.com → approver@example.com）：全链路跑通。**

```
[SMTP] 已投递（637ms）   主题：[DSH 审批] #40c10f69 需要你批准：probe-mail
[IMAP] 登录并选中收件箱成功（含 163 要求的 ID 命令）
[IMAP] 开始盯收件箱 …
       收到候选回复 UID 1624272441：令牌 40c10f69／结论 allow
收到你的回复：同意（会被放行）
```

**真机验收 ②（重启 DSH 后跑真实审批）：通过，且放行确实来自邮件。**
触发一次真实的权限升级请求（往工作区外写文件），审批人**只回邮件、没点界面弹窗**，命令随即执行成功。
插件自己的审计日志（`audit/audit.jsonl`）留下了三段 —— 这是「插件确实挂在 HOST 里」的直接证据：

```json
{"kind":"asked","token":"e0693c99","tool":"pwsh","reason":"escalate sandbox to danger-full-access: …","session":"session-8efee44d-…"}
{"kind":"decided","token":"e0693c99","uid":1624272442,"decision":"allow","outcome":"allowed-once","source":"email"}
{"kind":"settled","token":"e0693c99","outcome":"allowed-once","source":"race"}
```

`source":"email"` 是关键：请求先被本插件截住（`prepend` 生效）→ 通知邮件发出 →
60 秒后轮询到回复、令牌对上、判定 `allowed-once` → 操作随即执行，界面弹窗那条路一次都没用上。

**真机验收 ③（任务结束邮件，2026-11-09）：真实 SMTP 投递成功。**

用 `readSettings` + 真实 `sendMail` + `createTaskEndNotifier`，喂一段含用户附件
`上季度数据.xlsx`、`present` 两个交付文件（`周报.docx` / `周报.pdf`）与一条 assistant 答复的 turn：

```
已发出任务结束邮件：做一份上季度周报（第 1 轮，3 个附件文件名）
已发送轮数： 1
```

同一次冒烟还暴露了一个真 bug：不传 `auditFile` 时 `appendAudit(undefined, …)` 会走到
`mkdir(dirname(undefined))`，日志里出现 `审计写入失败（忽略）：The "path" argument must be of type string`。
现在 `appendAudit` 遇到空路径直接返回，`task-end.mjs` 的两处调用也先判 `if (auditFile)`，并补了回归用例。

真机暴露并修掉了四个只有真邮件才会出现的问题，每个都补了回归用例：

1. **账号名写错一位就全线 535**。`sendr@example.com` 与 `sender@example.com` 只差一个 `k`，
   前者 SMTP 回 `535 authentication failed`、IMAP 回 `NO LOGIN Login error or password error`，
   而两者用的是同一把授权码 —— 所以「协议三步都走完才拒」基本就是账号名或授权码的问题。
2. **163 不返回 UIDNEXT**：`SELECT` 里没有 `[UIDNEXT n]`，`STATUS (UIDNEXT)` 也只回 `MESSAGES`。
   原来按 `UIDNEXT-1` 取水位线会退化成 0，导致重扫全邮箱。现在的三级兜底是
   `SELECT 的 UIDNEXT → STATUS 的 UIDNEXT → UID SEARCH ALL 取现有最大 UID`；
   实测水位线取到 `1624272440`（2 封历史邮件），新邮件才处理。
3. **主题里的令牌被空格切开**：163 会把长主题切成两个 RFC2047 编码词，实测收到的是
   `#40c10f 69`。按 RFC 2047 §6.2，相邻编码词之间的空白必须丢掉；改之前令牌在主题里根本认不出来
   （那一次是靠正文里的令牌兜住的）。同时也要保留「编码词 + 地址」之间那个有意义的空格，两件事都写了用例。
4. **引用区标记是「---- 回复的原邮件 ----」**（还带一张管道表格），不在原来的「原始邮件 / Original Message」
   名单里，导致引用区整段漏进「你新写的话」——于是引用模板里的
   「批准 → 写「同意 #令牌」」会被当成你的意思：**一封「拒绝」会被判成「既同意又拒绝」而不生效**。
   补上该标记后，实测同一封信的可用文本从
   `"同意 #40c10f69\n\n\n\n---- 回复的原邮件 ----"` 变成干净的 `"同意 #40c10f69"`。

## 9. 已知限制

1. **邮件里没有具体命令与参数** —— DSH 审批接口只外传工具名、原因与调用 id（硬限制）。
2. **只在 turn 内有效**：你回得太晚（turn 已被中止）时回复作废，会话侧按 `cancelled` 处理。
3. **只有一次性放行**：DSH 没有「永久允许 / 记住规则」。
4. **界面卡片关不掉**（审批卡、提问卡都一样，已用源码确认）。客户端只要还握着那条转发过来的请求，
   `reconcile` 就会跳过这张卡的删除；Host 侧没有任何撤回 API。**而桌面优先（默认 30 秒）必然把卡弹出来**
   —— 于是现在的默认代价是：邮件答完之后，那张卡会留在屏幕上，得点一下才消失。
   想彻底没有卡就把 `desktopFirstMs` 设成 `0`（回到「纯邮件、不弹卡」的旧形态）。
5. **需要重启 DSH** 才加载。
6. 收件箱是**增量**读的：插件启动/首次请求之前的旧邮件一概不看（水位线取 `UIDNEXT`，
   服务端不给就退到 `UID SEARCH ALL` 的最大 UID）。
7. **限时提问（`askTimed`）**：超时后问题转为「continued」，此后答案走 Remote 的 `answer` 方法，
   本插件只负责前台那次等待；超时后回复的邮件不会自动生效。
8. **任务结束邮件只覆盖顶层会话**：subagent、有 `parentSession` 的子会话以及 `forked` 收尾都不单独发，
   避免一次任务炸出好几封；父任务收尾时统一通知。
9. **附件文件名来源有限**：只认本轮用户/助手消息里的 `file` / `image` 块，以及 `present` 工具声明的
   `files[].path`。用 shell 直接写文件但没走 `present` 的，插件没有可靠来源，不会凭空列出来。
10. **随信附上的本体只限 `present` 交付文件**：消息里的 file/image 块没有可靠磁盘路径，永远不会附本体。
    交付文件 ≥3 个、读不到、超限、不在白名单时，一律退化成只列名字。
11. **答复只取本轮最后一条带文字的 assistant 消息**；纯工具轮次会写「（本轮没有文字答复）」，
    不会回退到上一轮的内容。
12. **任务结束发信失败不重试**：只写日志与 `task-end-failed` 审计。完成通知是尽力而为，
    不能因为它联网失败去影响已经结束的任务。
13. **待命期的投递依赖 `ctx.sessionController`**：本部署里有；没有它的部署里窗口照开但投不进去，
    日志会写「本部署没有 sessionController」。命令是当**用户消息**投进去的（`source.kind = 'user'`），
    所以模型看到的跟你自己打字没区别 —— 它会照常调用工具、照常要审批。
14. **待命期投递没有令牌**：一旦会话已经恢复，那封邮件就完成使命了；重复投递会被
    `requestId` 去重挡住（同一条命令不会跑两遍），但**不同**邮件会各跑一遍。
15. **窗口不分会话新旧**：只要那个顶层会话还在（冷热都行），回信就投给它；归档会话会被 DSH 自己拦下。

## 10. 文件

| 文件 | 作用 |
|---|---|
| [src/plugin.js](src/plugin.js) | cordis 入口：读配置、两个瀑布各挂一个 prepend 应答者、卸载时收尾 |
| [src/answerer.mjs](src/answerer.mjs) | 核心：桌面优先窗口（界面先答则不发信）、令牌待办表、轮询生命周期、审计（审批与提问共用） |
| [src/followup.mjs](src/followup.mjs) | 邮件待命：完成邮件后的窗口、认出命令邮件、投回会话（`sessionController.prompt`） |
| [src/config.mjs](src/config.mjs) | 配置归一化（含 secrets 文件） |
| [src/notify.mjs](src/notify.mjs) | 审批通知邮件文案（纯文本 + HTML） |
| [src/task-end.mjs](src/task-end.mjs) | 任务结束通知：切本轮事件、取最后答复与开始时间、收集附件文件名、挑选并装载交付文件、发信与去重 |
| [src/decision.mjs](src/decision.mjs) | 审批的两道筛子：只看 header → 解正文出结论；待命期的 `screenCommandHeaders`（不要求是回复） |
| [src/questions.mjs](src/questions.mjs) | 提问的邮件渲染（题号/选项）与回复解析（序号/原文/自定义/多选/跳题） |
| [src/token.mjs](src/token.mjs) | 一次性令牌生成与抽取 |
| [src/mime.mjs](src/mime.mjs) | MIME 编解码（RFC2047 / base64 / QP / multipart / HTML→文本 / 引用隔离） |
| [src/mail-smtp.mjs](src/mail-smtp.mjs) | 零依赖 SMTP（465 隐式 TLS / STARTTLS / AUTH LOGIN→PLAIN） |
| [src/mail-imap.mjs](src/mail-imap.mjs) | 零依赖 IMAP（含 163 必需的 ID 命令、UID 水位线、断线重连） |
| [src/socket.mjs](src/socket.mjs) | 共用的 TCP/TLS 行读取器（按字节，字面量安全） |
| [test/run-tests.mjs](test/run-tests.mjs) | 94 项离线回归 |
| [test/run-button-tests.mjs](test/run-button-tests.mjs) | 41 项按钮形态离线回归 |
| [test/servers.mjs](test/servers.mjs) | 假 SMTP / 假 IMAP 服务端 |
| [tools/probe-mail.mjs](tools/probe-mail.mjs) | 真实邮箱连通性诊断 |
| [examples/cordis.patch.snippet.yml](examples/cordis.patch.snippet.yml) | 装配片段 |
| `secrets.json` | 授权码（唯一存放处，勿提交） |
