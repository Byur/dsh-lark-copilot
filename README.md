# dsh-lark-copilot

> 把私人 Agent 接进飞书**私聊**的 DSH 宿主内插件：飞书长连接把消息投进 **DSH Desktop 宿主里的一条会话**（按 Workspace 归属），回答以卡片回到原消息，Agent 的反问与工具审批可以在飞书里作答，定时任务可以主动联系你。
>
> 环境变量统一用 `LARK_COPILOT_*` 前缀，状态目录默认 `$DSH_HOME/lark-copilot`。

## 它解决什么

- **会话归属**：每条飞书私聊绑定到自己配置的 Workspace 下的一条 DSH Session，Desktop 侧边栏里出现在对应分组——工作会话和私人会话不会混在「未分组」里。
- **回答就在飞书里**：回答卡回复在你那条消息上，状态从「排队中 → 处理中 → 已完成/已停止/失败」；带「停止」「撤回」按钮。
- **图文混排**：回答里写 `![说明](/绝对路径.png)`（或相对工作区的路径），卡片会把图片上传并内嵌在对应位置，前后文字照常排版；单图 ≤10MB，发不出去时退回一行文字说明原因。
- **引用回复**：你引用一条消息（文本、富文本或卡片）再提问时，插件会用 `parent_id` 拉回被引用的那条消息，把它的正文作为 `[引用消息] …` 补进这一轮，模型因此知道你在说哪张图/哪条回答；读不到就照常回答。
- **反问与审批**：Agent 调 `ask_user_question` 时飞书弹选项卡；工具要授权时飞书弹「允许一次 / 拒绝」。**只接管飞书发起的那一轮**，桌面端发起的轮次照旧弹在桌面。这条只在**宿主轮次**生效（见「一轮由谁执行」）：CLI 子进程是独立 DSH 进程，它内部的问与审批到不了宿主。
- **主动联系**：配置里写定时任务，到点投喂一条消息，回答作为新卡片发出。
- **不需要公网**：飞书长连接是出站连接，不要公网 IP、域名、证书、反向代理。

## 边界（先读这段）

- **Agent 在线 = DSH Desktop 在跑**。合盖休眠、退出 App、升级期间都不可用；飞书事件在约 7.5 小时内会重推，恢复后能补，但不保证实时。
- **私聊只服务 owner 一个人**；**群聊默认不接管**：owner 在群里 @ 一次机器人，它会私聊你一张确认卡，点「允许」才接入（可选只读/可写），整个群用一条独立会话。也可以在 `chats` 里预先写 `chatType: group` 跳过确认。默认只有 @ 机器人 才响应，成员白名单用 `allowSenders`（不写就只认 owner）。
- **一个飞书自建应用只连一条长连接**。不要和别的飞书插件共用同一个 App，也不要在两台机器上同时跑。
- **同一 `DSH_HOME` 只能有一个 host**：不要同时开 Desktop 和 `dsh web`。
- 飞书卡片上限 30KB、回答正文超过 8000 字会被截断并提示去 Desktop 看；发送限频 5 QPS/人，插件已经做了节流。
- **插件只新增一个通知工具 `feishu_notify`**：除此之外，飞书会话能用的工具、provider、agent preset 都来自当前 profile / 会话配置；装不装别的插件，不影响这条入口。

## 独立运行（只装这一个插件）

插件是自包含的：`lib/` 里没有任何 `import` 指向其它第三方 DSH 插件。只装 `dsh-lark-copilot` 时，它照样提供完整的飞书入口，缺的只是下面这些可选能力。

必装的宿主服务（`inject` 里声明，缺了插件不会激活）：

| 服务 | 用来做什么 |
|---|---|
| `agents` | 取会话的 live agent、当前 model |
| `sessionController` | 建/唤醒/投喂/取消会话、改名、选模型 |
| `workspaceRegistry` | 解析或注册 Workspace，把会话挂进侧边栏 |

可选服务缺席时自动降级，不会让插件加载失败：

| 服务 | 缺席时 |
|---|---|
| `credentials` | 退回环境变量 / `.env` 里的 App ID、Secret |
| `userQuestions` | 反问不弹飞书（日志告警），交给桌面端 |
| `approval` | 工具审批不弹飞书（日志告警），交给桌面端 |
| `permissionPresets` | 新会话不套权限预设，用宿主默认 |
| `sessionQuery` | `/switch` 找不到会话；其余功能正常 |
| `sessionProjectionCache` | 会话标题读不到，`/switch` 只按 ID 前缀匹配 |
| `sessionTitle` | 改名退回 `sessionController.rename` |
| `tools` | 不注册 `feishu_notify` 工具（仍可通过 `notify-outbox` 文件发件箱发通知） |
| `webServer` | 不暴露设置页管理 API（仍可通过 `config.json` 或环境变量配置） |

外部依赖（都不是 DSH 插件）：

| 依赖 | 什么时候需要 |
|---|---|
| 飞书企业自建应用（长连接 + 机器人） | 永远需要 |
| `dsh` CLI 子进程 | `auto` 模式宿主接不住时、`cli` 模式、定时任务 |
| 本地 Ollama（`qwen3:8b`） | 只在开启意图路由后需要；不可用时全部降级走 `dsh` |
| 一个可写的「待整理」目录 | 只有 `/note`、速记规则、速记模式需要；不要求装 Obsidian |

除主动通知工具 `feishu_notify` 外，它**不提供**新的 provider：飞书会话能调用的其余工具、能用的模型，都来自该会话的 agent preset 与 profile 配置。

## 前置条件

- DSH `0.2.2-rc.1`（与 Desktop 一致）。插件只依赖 `sessionController`、`workspaceRegistry`、`agents` 三个宿主服务。
- 一个**企业自建应用**（飞书 / Lark），开启机器人能力。
- 想控制的那些目录已经是 DSH 的 Workspace（或让插件自动注册：它会调 `workspaceRegistry.create`）。

## 第一步：飞书开发者后台

在 <https://open.feishu.cn/app> 建一个**企业自建应用**，然后：

1. **添加应用能力**：开启「机器人」。
2. **事件与回调**：
   - 订阅方式选「**使用长连接接收事件**」；
   - 添加事件 `im.message.receive_v1`（只加 v2，不要同时加 v1）；
   - 「**回调配置**」的订阅方式也选「使用长连接接收回调」，添加 `card.action.trigger`（只加新版，不要加 `card.action.trigger_v1`）。
3. **权限管理**（最小集）：
   - `im:message.p2p_msg:readonly` —— 接收私聊消息
   - 群聊再加 `im:message.group_at_msg:readonly`（只收 @ 机器人 的消息，配合默认的 `requireMention`）或 `im:message.group_msg:readonly`（收群里所有消息）
   - `im:message:send_as_bot` —— 以机器人身份发消息
   - 想在消息里带图片/文件再加 `im:message:readonly`；**引用回复**也要它（读被引用的那条消息）
4. **可用范围**：只勾自己（个人 Agent）。给某人发消息要求他在可用范围内，否则报 `230013`；用户关闭机器人消息则 `230053`。
5. **创建版本并发布**。事件、回调、权限的改动都要重新发布才生效。
6. 抄下「凭证与基础信息」里的 **App ID** 与 **App Secret**。

> 长连接是集群模式、不广播：同一 App 开两条连接，事件会被随机分给其中一条。开发时请另建一个应用。

## 第二步：装进 Desktop profile

```bash
cd <repo>/dsh-lark-copilot
npm install                     # 装 @larksuiteoapi/node-sdk
dsh plugin --profile desktop add link:<repo>/dsh-lark-copilot
```

装完检查 `~/.dsh/profiles/desktop/package.json`：

- `dependencies` 里有 `"dsh-lark-copilot": "link:..."`；
- `dsh.profile.bundles` 里有 `"dsh-lark-copilot"`。

如果 pnpm 报 `ERR_PNPM_IGNORED_BUILDS: protobufjs`（lark SDK 的传递依赖带 postinstall），在 `~/.dsh/profiles/desktop/pnpm-workspace.yaml` 加：

```yaml
allowBuilds:
  protobufjs: true
```

然后重启 DSH Desktop。

## 第三步：配置（界面直接填，开箱即用）

安装重启 DSH Desktop 后，打开 **设置 → 飞书 Copilot**（或在插件详情页点击配置）：

1. 填入飞书自建应用的 **App ID** 与 **App Secret**，点击 **「保存并连接」**；
2. 连接状态徽章变为 **「已连接」** 即说明长连接已通（无需重启 Desktop，也无需手改 `.env`）；
3. **默认工作区** 留空时会自动选用当前可用的工作区（或自动创建 `~/.dsh/lark-copilot/workspace`），也可以在下拉框里直接指定；
4. 在飞书私聊里给机器人发第一句话，**首个发送私聊的账号会自动绑定为 Owner**，随时可在设置页面点击「重置绑定」。

### 配置存储与高阶覆盖（可选）

- 设置页保存的配置存在 **`~/.dsh/lark-copilot/config.json`**，密钥也会同步写入 DSH 凭据存储（`$DSH_HOME/.credentials.yaml`）；
- 若需要针对特定群聊/私聊做细粒度控制（指定目录、`allowSenders`、`requireMention`、指定 `provider/model`），可编辑 `config.json` 中的 `chats`；
- 高阶用户仍可通过环境变量覆盖（DSH 启动器会自动读取 `$DSH_HOME/.env` 与进程环境），变量前缀统一为 `LARK_COPILOT_*`（见 [.env.example](.env.example)）。

### 一轮由谁执行

`LARK_COPILOT_TURN_MODE` 决定这一轮由 **Desktop 宿主**跑还是由 **CLI 子进程**跑：

| 值 | 行为 |
|---|---|
| `auto`（默认） | 先让宿主接：新会话由宿主建、宿主跑；已存在会话由宿主续。宿主在超时内没认领这一轮（说明这个宿主驱动不了），插件会**记住**并改用 CLI，不再每条消息都白等一次 |
| `cli` | 只走 CLI。**桌面端打开同一条会话时会撞写句柄**（`already owned by an active write handle`），界面上打开那条会话也会报错，直到这一轮跑完 |
| `host` | 只走宿主，接不住直接失败（不静默退化；用来确认宿主到底能不能驱动） |

`LARK_COPILOT_HOST_TURN_TIMEOUT_MS` 是等宿主认领这一轮的时长，默认 8000ms。

**反问与审批只在宿主轮次生效**：插件在宿主的 `user-questions/request` 与 `approval/request` waterfall 上挂应答，只接管「飞书发起且还在跑」的那一轮（`turns.activeTurnOfSession`）。CLI 子进程在自己的进程里问，插件看不到，那一轮会按 CLI 自己的策略处理。

- 反问支持两种形态：**有选项**的题发按钮（每题最多 5 个），**单题自由文本**发一张「需要你回复」的卡，你在这个会话里的下一条普通消息就是答案（群聊里这张卡发在 owner 私聊，所以直接在私聊里回那句话即可）；多题且含自由文本的批次仍让给桌面端；
- 群聊里的反问/审批卡片一律发到 **owner 私聊**（卡片里带群/工具信息，不摊在群里）；owner 点完结果照常回到群里那条回答卡；
- 审批支持「允许一次 / 本轮放行该工具 / 拒绝」；
- 这一轮结束或被 `/stop` 时，还挂着的卡片会被标成「已作废」，不会永远吊着。

为什么会有这个开关：一条会话同时只允许一个写者。CLI 子进程跑的时候独占 `session.lock`，你在桌面端点开这条会话就会报错；反过来，桌面端开着时 CLI 也拿不到句柄。让宿主跑就没有这个问题，而且审批/反问天然走桌面端的 seam。

### 意图路由（可选：本地 Qwen 三路由）

接一个本地 Qwen3 分类器，把每条消息先分到三条路由之一，再交给对应执行体。默认关闭，`config.json` 里 `router.enabled: true` 即开启（热加载，不用重启）。

**判定顺序是固定的**，越靠前越先命中：

1. **显式命令**：`/note`、`/loc`、`/dsh` 跳过规则与分类器（即使 `enabled: false` 也生效）；
2. **速记模式**：`/note on` 或卡片按钮开启后，窗口内的每条消息直接写入待整理（同样不受 `enabled: false` 影响）；
3. **记事规则（纯规则，不调模型）**：以触发词开头就是「写入待整理」；
4. **本地分类器**：只区分 `dsh` 与 `local`，`obsidian` 不再由分类器产生；
5. **降级**：分类器不可用时直接走 `dsh`，不再等分类超时。

| 路由 | 执行体 | 适合什么 |
|---|---|---|
| `dsh` | DSH 宿主 → 主会话模型（跟随工作区/会话配置） | 复杂任务：联网检索、读写代码/文件、跑命令、多步分析、整理已有笔记 |
| `local` | DSH 宿主 → `ollama` / `qwen3:8b`（只读） | 简单应答：闲聊、短句翻译、基础概念、简单计算、文字润色 |
| `obsidian` | 直接写入 `obsidian.inboxDir` 下 `YYYY-MM-DD.md` | 速记：明确的「记一下 / 备忘 / 灵感」类碎片记录 |

**记事规则**（命中即写入，不经过分类器）：

触发词分动词型与名词型两类（都可前置「请 / 帮我 / 麻烦」，也支持「突然想到一个点子」式开场）：

| 类型 | 触发词 | 分隔符要求 | 例子 |
|---|---|---|---|
| 动词型 | `收进待整理`、`放到待整理`、`写进待整理`、`加入待整理`、`存待整理`、`记录一下`、`记一下`、`记下来`、`记一笔`、`记住` | 可无分隔符，直接跟正文（也可带冒号、逗号或空白） | `记一下周五交房租` → 写入待整理 |
| 名词型 | `备忘`、`待整理`、`灵感`、`想法`、`点子` | **必须**后接冒号（`:` / `：`）、逗号（`,` / `，`）或换行 | `备忘：交房租`、`想法` 后换行接正文 → 写入；`想法很好`、`待整理里昨天记了什么` → 不写入 |

没有分隔符的名词短语会被当作查询或陈述，不写入待整理。

- **句尾触发词**：也支持把触发词放在句尾，如「这个方法不错，记一下」「明天要交房租，记一下。」——`记一下 / 记下来 / 记一笔 / 记录一下 / 记住 / 备忘 / 备忘一下` 出现在句尾时（可前置「帮我 / 麻烦 / 请」，可后接「吧 / 啊 / 哦 / 呀」与句末标点），触发词之前的正文即为条目；
- **「执行尾巴」例外**：`顺便 / 另外 / 再帮我 / 同时 / 然后 / 顺手` 之后 8 个字内出现动作字（如「顺便查一下」）时，说明你要的是「记完去做」，这条消息按普通任务交给分类器（句尾触发词同样要过这道检查）；
- **「读/查/整理笔记」永远走 `dsh`**：「我待整理里昨天记了什么」「把笔记归档一下」这类请求要读写文件、要远端模型，规则只负责识别，执行体固定是 `dsh`。

**速记模式（连续口述）**：说一句 `/note on`（默认 10 分钟），或在 `/help`、`/status`、写入确认卡上点「开启速记 10 分钟」。窗口内**每条消息**都直接写进待整理，不用再带触发词，也不经过分类器；清噪照常执行。

- 开启后的卡片会显示剩余时间与本次已写入条数，并带「结束速记 / 延长 10 分钟」按钮；`/note status` 随时看状态，`/note off` 提前结束。
- 时长默认 10 分钟，`/note on 30` 可指定 1~120 分钟；「延长」在剩余时间上叠加，总剩余不超过 120 分钟。
- `on`、`off`、`status` 是保留子命令；要记这两个词本身，写成完整句子即可（如 `/note on 这个改动` 会被当成正文）。
- **群聊不启用**：群里的 `/note on` 会被拒绝，确认卡也不放这个入口，避免把群聊全部写进笔记。
- 窗口只存在内存里：**进程重启即失效**，不会在升级后半夜继续往笔记里写。
- 窗口内显式命令仍然优先：`/dsh`、`/loc`、`/note <内容>` 照常按命令执行；引用别条消息时，只有正文为空才用被引用内容当条目（与 `/note` 一致）。
- 速记模式只接管「记」，不接管「查」：窗口内说「待整理里昨天记了什么」「把笔记归档一下」仍按查询走 `dsh`，不会被写进笔记。

**写入前的本地清噪 + 断句（可选）**：`polish.enabled` 打开时，规则拆分后的条目会在写入前过两道处理——先由**确定性规则清噪**，再**只在需要时**让本地 Qwen3 插标点。**不是分点提取，也不是整理**。

- **为什么不再叫「润色」**：实测 `qwen3:8b` 自由删噪声时，8 条真实噪声句只清干净 3 条；提示词里只要写上「含数字 / URL / 英文就只加标点」，整句立刻变保守，清干净率跌到 3/6。更糟的是 `呃 feishu 的卡片标题改成飞书兜底那个方案我觉得还行` 这种句子——模型真删了噪声，却因为改动了字符被判「不忠实」整条退回原文。删噪声是确定性的事，交给不确定的模型两条路都通向「噪声保留」，所以：**规则负责删，模型只负责断句，一个字符都不许改。**
- **第一步：规则清噪（确定性）**：按固定词表从长到短全量删除口头语，再合并重复代词（`我我` → `我`）、修掉删词后留下的空标点、去掉紧邻的重复子句，最后只折叠连续空白（单个半角空格保留）。同输入永远同输出，可逐条单测，误删也能 review。
  - 词表全文（顺序有意义，长词在前，避免 `就是说那个` 被 `就是说` 截断）：`嗯就是那个`、`呃那个就是`、`就是说那个`、`然后那个`、`那个啥`、`就是那个`、`嗯就是`、`呃就是`、`嗯那个`、`呃那个`、`就是说呢`、`就是说`、`因为呢`、`然后呢`、`之类的`、`哼哼`、`嗯嗯`、`呃呃`、`唔唔`、`呃`、`嗯`、`唔`。
  - **空标点清理**：删掉 `嗯` 会让 `嗯，可是` 变成 `，可是`、`不然的话，嗯，不然的话` 变成 `不然的话，，不然的话`，所以删词后依次修四个位置：紧贴其它标点的逗号、重复标点、句末标点之后的逗号、句首标点。
  - **紧邻重复子句**：语音重启会造成 `最近那个GPT，最近那个GPT，` / `不然的话，嗯，不然的话，` 这样的相邻重复，规则会丢掉后一个（连同它的后缀标点）。只处理**紧邻**重复：`我开了那个暖气` 与 `把那个暖气关了` 语义相关但不同，两者都保留。
  - **明确不删**四种：裸 `那个`（`那个报错` / `最近那个GPT` / `把那个暖气关了` 里是指示词）、裸 `然后`（`先跑测试然后提交` / `然后现在就感觉` 里是顺序连接）、`对呀`（可能是真实回答，不是接话语气词）、`啊`（`好啊` 是语气，不是填充）。
- **触发条件只有两条**，与「规则真的删得掉东西」严格对齐：命中上面的噪声词表，或原文 24 字以上却完全没有标点。干净笔记直接写文件，**0ms**、不碰模型；`先跑测试然后提交` 这类删不动的句子也不会被误触发。
- **第二步：模型只插标点**：去噪后整段仍然没有任何标点时，才把文本交给本地 `qwen3:8b`，提示词只允许插入标点、调整空白。去噪后原文本来就有标点（如 `呃明天上午十点开会，记得带合同。`）就直接落盘，不花那一次 1 秒级推理。
- **校验（两道都过才采用模型输出）**：
  1. **字符全等**：输出与输入去掉标点与空白后必须完全相同；多一个字、少一个字、换一个字、换顺序都拒绝；
  2. **事实 token 逐字逐序**：`qwen3:8b` 的冒号、URL 的 `://` 与 `-` 都算事实本身。字符全等看不出 `qwen3:8b` → `qwen3 8b` 这类改动，所以必须额外比 token。
- **长度与条数上限只限制模型**：`maxChars` / `maxItems` 超限时跳过的是**模型断句**，规则清噪照做——一条 300 字以上的语音笔记仍会删掉全部口头语，只是不再请模型插标点（`reason: 'too-long'`）。规则是 O(n) 的纯字符串操作，没有理由被模型的成本上限挡住。
- **两级兜底**：模型不可用、超时、报错、条目数不对、输出被改字——任一失败都落盘**去噪后的文本**，绝不退回带噪原文。最差情况下用户拿到的也只是一份没断句的干净文本。
- **模型固定 `qwen3:8b` + few-shot**：提示词带两条「只插标点」的真实示例。不用 1.7B 是因为实测它会把 few-shot 示例的答案直接抄成输出，属于灾难性替换。
- **已知限制**：不做错别字纠正（`很行` 不会变成 `银行`）。实测 8B 在「一个字都不许改」的明确要求下 6/6 一字未改；即使改了也会被字符全等校验拒绝。错字原样落盘，靠卡片上的「撤销写入」或手工修。

**本地模型健康（失败安全）**：分类前先嗅探 Ollama（`/api/tags`，结果按 `health.ttlMs` 缓存，默认 30s）。连接失败累计到 `health.failureThreshold`（默认 2 次）就打开熔断 `health.cooldownMs`（默认 60s），期间**0 延迟**直接降级走 `dsh`；冷却结束后的下一次请求重新探测（半开）。模型缺失（`/api/tags` 里没有匹配的 `classifierModel`，按 tag 归一化匹配，如 `qwen3` 命中 `qwen3:8b`；一个模型都没装也算缺失）单独标记为 `model-missing`，不打开熔断。分类超时、报错或 `local` 置信度低于阈值时同样降级走 `dsh`，绝不因为本地模型不可用而丢消息。

- **一个飞书 appId，两条 DSH 会话**：绑定里分别记 `dshSessionId` 与 `localSessionId`，简单问题在本地会话里聊，复杂任务在 DSH 会话里跑，上下文互不污染。
- **零摩擦纠错**：回答卡上带按钮——本地答的可以「改用主会话重答」，写进待整理的可以「撤销写入」，分错路由的可以「改交主会话处理」；点一下立即改道，不用重发消息。
- **手动直达**：`/dsh`、`/loc`、`/note` 前缀跳过分类器；`/router on|off|status` 看状态（`/router status` 里能看到记事规则与本地模型熔断状态）。

**降级与规则结果在卡片上可见**（正常分类路径不加前缀）：

- 兜底：标题前缀 `[飞书·兜底]` 保持不变，正文按真实原因给中文说明——分类器熔断 / 缺模型 / 不可达 / 探测失败 / 分类失败，以及记事规则写不了时的待整理目录未配置、条目为空、置信度不足等；不再把 `circuit-open` 这类英文机读码印到卡片上（机读码只进日志与 `/router status`）；
- 读笔记：标题前缀 `[飞书·读笔记]`，正文注明「读取/整理笔记需要远端模型」；
- 写入待整理（append）：保持「已记入待整理」确认卡；私聊的确认卡多一个速记入口（未开启时「开启速记 10 分钟」，窗口内「结束速记」），速记模式下标题变为「速记中 · 已记入待整理」，正文显示剩余时间与本次第几条。

**`/router status` 输出**：逐行给出 `开关`（含运行时覆盖与群聊是否启用）、`Ollama` 在线状态与已装模型、`分类模型` 与超时/保活、`记事规则`（路由关闭或未配置待整理目录时直接说明未生效原因）、`本地模型`（熔断状态 `open`/`closed`、连续失败次数、剩余冷却秒数）、`路由配置`（dsh / local / obsidian 三条），以及命中统计 `dsh / local / obsidian / fallback / note / override`。

配置分三层，推荐只在本机写：

1. **DSH 全局 provider**（`~/.dsh/profiles/desktop/cordis.patch.yml`）：在 `llm-pi-ai.config.providers` 下加 `ollama`（`baseURL: http://127.0.0.1:11434/v1`，模型 `qwen3:8b`），DSH 才能原生跑本地模型；
2. **热加载 JSON**（`~/.dsh/lark-copilot/config.json`）：整个 `router` 块写这里，含本机 `inboxDir`、各路由 provider/model，按 mtime 每条消息热加载，不进 git；
3. **可选平铺 `.env`**：`LARK_COPILOT_ROUTER_ENABLED` / `LARK_COPILOT_OLLAMA_URL` / `LARK_COPILOT_ROUTER_MODEL` / `LARK_COPILOT_OBSIDIAN_INBOX_DIR`，优先级最高但改完要重启。

清噪断句与健康两项默认值就在 `router` 块里，按需覆盖：

| 配置项 | 默认值 | 环境变量 | 作用 |
|---|---|---|---|
| `polish.enabled` | `true` | `LARK_COPILOT_POLISH_ENABLED` | 写入前是否做规则清噪 + 按需断句 |
| `polish.timeoutMs` | `6000` | `LARK_COPILOT_POLISH_TIMEOUT_MS` | 单次断句超时（300~30000） |
| `polish.maxChars` | `300` | `LARK_COPILOT_POLISH_MAX_CHARS` | 超过这个长度只跳过模型断句，仍做规则清噪（100~2000） |
| `polish.maxItems` | `6` | `LARK_COPILOT_POLISH_MAX_ITEMS` | 超过这个条目数只跳过模型断句，仍做规则清噪（1~20） |
| `health.enabled` | `true` | `LARK_COPILOT_HEALTH_ENABLED` | 分类前是否嗅探本地模型 |
| `health.ttlMs` | `30000` | `LARK_COPILOT_HEALTH_TTL_MS` | 嗅探结果复用窗口 |
| `health.cooldownMs` | `60000` | `LARK_COPILOT_HEALTH_COOLDOWN_MS` | 熔断冷却时长 |
| `health.failureThreshold` | `2` | — | 连续失败多少次打开熔断 |
| `health.probeTimeoutMs` | `400` | — | 单次健康探测超时（毫秒，200~5000） |

仓库里的 `cordis.patch.yml` 只留通用默认值：`enabled: false`、空 `inboxDir`、不含任何本机路径。

### 定时任务（可选）

定时任务不走环境变量，写在 bundle patch（`dsh-lark-copilot/cordis.patch.yml` 的 `schedules`）或 `config.json` 里：

```yaml
    schedules:
      - id: morning
        chatId: 'oc_你的私聊_chat_id'
        prompt: 汇总今天的待办，按优先级列出来
        at: '2026-11-15T09:00:00+08:00'
      - id: hourly
        chatId: 'oc_你的私聊_chat_id'
        prompt: 看一眼构建队列，有失败就说
        everySeconds: 3600
```

配置只描述「跑什么」，运行历史存在 `state.json`：

- 插件启动时把配置同步进 state，改配置不用手改 state.json；`config.json` 热加载后也会再同步一次（改期/新增不用重启）；
- `everySeconds` 至少 60；一次性任务用 `at`；
- 启动时会先扫一遍，合盖/重启期间错过的一次性任务补跑一次；
- 一次性任务跑过之后不会因为重启再发一遍（签名 `id@at` 记在 `state.json` 的 `completedSchedules` 里）；改了 `at` 就当作另一件任务重新排期；
- 从配置里删掉的任务会从 state 里移除（只删 `origin: 'config'` 的条目，手工写进 state 的不动）；
- 定时任务固定用 `dsh --profile headless` 子进程执行（不走宿主轮次），所以它没有「停止」按钮，也不支持回答内嵌图片。

### 本机配置文件（可选，JSON 版）

图形化设置页保存的内容也写入此文件；如需手动批量配置 `chats` / `schedules` / `router`：

```
~/.dsh/lark-copilot/config.json
```

```json
{
  "appId": "cli_xxx",
  "defaultWorkspace": "/path/to/workspace",
  "chats": {
    "oc_xxx": {
      "workspacePath": "/path/to/workspace",
      "titlePrefix": "[私人]",
      "permissionPreset": "workspace-write",
      "chatType": "p2p"
    }
  },
  "ownerOpenId": "",
  "answerConcurrency": 3
}
```

`permissionPreset`（权限档位）不再只对新会话生效：每轮投喂前插件会比对会话当前预设与绑定配置，不一致就同步一次（日志 `权限档位 … → …（已对已有会话同步）`），`/status` 也会提示改档位后用 `/new` 兜底。宿主缺少 `permissionPresets` 服务时只告警一次，不会让消息失败。

文件改动会自动按 mtime 热加载（无需重启 Desktop）。状态目录默认 `$DSH_HOME/lark-copilot/`（可用 `LARK_COPILOT_STATE_DIR` 覆盖）。

## 第四步：验证

1. 在 **设置 → 飞书 Copilot** 保存凭据后，界面显示「已连接」（或日志里出现：`已订阅 user-questions/request`、`已订阅 approval/request`、`飞书长连接已建立`、`插件已加载（… owner …）`。
2. 飞书里私聊机器人发 `/help`，应收到「可用命令」卡（这一步不建会话）。
3. 发一句普通的话：会先回一张「排队中」卡，然后变成「处理中 → 已完成」；Desktop 的侧边栏对应 Workspace 分组下出现这条会话。
4. 让 Agent 问你一个问题（例如「问我一个问题再继续」），飞书里应弹出选项卡，选完点「提交」，会话继续。
5. 触发一次需要授权的操作，飞书里应弹「允许一次 / 拒绝」。

## 命令

只对 owner 生效（群聊里成员白名单的人可以提问，但命令只给 owner），由插件拦截，不消耗模型调用：

| 命令 | 作用 |
|---|---|
| `/new` | 在当前 Workspace 下新建会话并切换绑定 |
| `/new local` | 只重建本地 Qwen 会话（`localSessionId`） |
| `/new all` | 两条会话（dsh / local）一起重建 |
| `/note <内容>` | 强制走 obsidian 路由，直接记进待整理 |
| `/note on [分钟] \| off \| status` | 速记模式：窗口内每条消息直接写入待整理（默认 10 分钟，仅私聊） |
| `/loc <内容>` | 强制走 local 路由（本地 Qwen3） |
| `/dsh <内容>` | 强制走 dsh 路由（主会话），跳过分类器 |
| `/router [on\|off\|status]` | 开关意图路由 / 看当前路由与命中统计 |
| `/ws [路径或名称]` | 打开多工作区漫游面板或直接切换到指定工作区（支持 `/workspace`）；切到当前工作区是 no-op，切到无历史的工作区只清空会话绑定、下一条消息新建（不抢占别的休眠会话） |
| `/switch [会话ID前缀]` | 打开可视化会话切换面板，或按前缀切到同一 Workspace 里的另一条会话；面板显示的短 ID（如 `1b155524`）可直接使用，`session-` 前缀可省略 |
| `/stop [all]` | 停止当前会话（或 `all` 全部）正在跑的任务 |
| `/status` | 打开移动工作台实况总控卡（支持 `/panel`、`/dashboard` 与一键置顶；含权限档位提示与插件自检计数） |
| `/help` | 命令清单 |

## 故障排查

| 现象 | 先看哪里 |
|---|---|
| 消息没反应 | 日志里有没有 `飞书长连接已建立`；飞书后台的事件订阅是否已发布；是不是另一个进程共用同一个 App |
| 一直「排队中」 | Desktop 端那条会话是否在跑别的轮次；日志里 `已投喂` 之后有没有 `turn` 相关 |
| 一直「处理中」但会话已经结束 | 宿主 `user/message` 事件不带 turn，插件从 `turn/start` 补轮次号；插件重启遗留的半截卡会在启动时自动标成「已中断」 |
| 群聊会话没进工作区 | 工作区目录是否存在（创建前会自动 `mkdir -p`；目录缺失会让 CLI 的 chdir 直接 ENOENT）；绑定键是否带上了 appId/tenantKey |
| 第二轮报 `already owned by an active write handle` | 这条会话正在桌面端打开：宿主握着写句柄，CLI 抢不到。插件会自动改由宿主投喂（日志 `改由宿主投喂这一轮`）；请先切走/关掉桌面端那条会话 |
| 回答卡不动 | 日志里 `回答卡更新没发到飞书`（带 `message_id` / `code` / `msg`）；卡片是否超过 30KB（会改成「内容过长」）。终态 PATCH 失败时插件会改发一条新卡兜底 |
| 热重载后卡片和反问突然都不弹 | 日志里搜 `[自检]` 与 `检测到同一状态目录`。插件会主动卸载同进程的热重载残留实例；若出现 `同进程的旧插件实例锁` 或 `另一个进程（pid=…）`，重启 DSH Desktop，并确认同一个 `DSH_HOME` 只有一个 host |
| 权限档位改了没生效 | `/status` 会显示当前档位与自检计数；已有会话在下一轮投喂前会自动同步绑定里的档位，日志 `权限档位 … → …（已对已有会话同步）`。若宿主没有 `permissionPresets` 服务，或同步后仍不生效，发 `/new` 重建会话 |
| `state.json` 里的绑定和实际在跑的会话对不上 | 日志里搜 `[自检] 检测到磁盘绑定` / `不知道的绑定`：这通常意味着同时有两个插件实例在写状态。插件仍以内存为准并告警，下一次落盘会用内存版本覆盖磁盘；请确认是否同时开了两个 host |
| 反问/审批不弹飞书 | 日志 `这一轮不是飞书发起的，让给桌面端`——只接管飞书发起的轮次 |
| 凭据没生效 | 直接在 **设置 → 飞书 Copilot** 保存并点击「重新连接」；如通过环境变量配置，请确认变量名以 `LARK_COPILOT_` 开头并写在 `$DSH_HOME/.env` 或进程环境中 |
| 重启后绑定消失 | 状态目录是否可写；`state.json` 是否被杀掉（插件卸载时会 flush） |
| 在桌面端删掉会话后再发消息 | 入队前会检查会话目录，不在就自动新起一条、更新绑定里的会话 ID（日志 `已经不在了，改用新会话`） |

## 开发

```bash
npm run check   # 语法检查每个模块
npm test        # 322 个离线用例：纯逻辑 + 假宿主/假飞书/客户端 UI 跑通
```

测试用 `globalThis.__dshLarkCopilotSdk` 注入飞书 SDK 替身（见 `test/fake-sdk.mjs`），不联网、不要真实凭据。

代码结构：

```
lib/
  index.js                 装配：配置、状态、凭据、连接、订阅、生命周期
  common/constants.js      常量与文案上限
  core/config-store.js     本机 config.json 原子读写与 mtime 热重载
  core/env-config.js       环境变量覆盖层：owner / chat→工作区 / 并发（可选）
  core/router.js           意图路由：配置归一化、分类提示词、置信度、降级、跨路由短期记忆
  core/note-mode.js        速记模式窗口：按 chatId 计时、延长、计数（只存内存）
  core/text.js             用户文本清洗、图片语法切段、命令解析、回答截断
  core/cards.js            卡片 JSON 2.0（回答卡/文字卡/图片元素/按钮）
  core/store.js            状态 JSON 原子写（tmp+rename），事件去重只在内存
  core/self-check.js       自检：入站/开卡/出站失败与孤儿轮次计数，统一打 `[自检]` 日志
  core/instance-guard.js   单实例守卫：热重载残留主动卸载、跨进程重复实例明确告警
  core/binding.js          chat → Workspace → Session 的绑定、/new /switch、群注册
  core/turns.js            轮次注册表：哪一轮是飞书发起的（turn/start 补轮次号）
  core/turn-mode.js        TURN_MODE / 宿主认领超时
  core/scheduler.js        定时任务：配置同步进 state、at / everySeconds、启动时补一次、一次性任务不重复补
  local/ollama.js          本地 Ollama 客户端：结构化 chatJson、healthCheck
  local/ollama-health.js   健康嗅探：TTL 缓存 + 连续失败熔断（半开恢复）
  local/polish.js          写入前清噪 + 断句：规则删口头语，模型只插标点（失败落盘去噪结果）
  local/obsidian-inbox.js  待整理写入：按天 YYYY-MM-DD.md 追加、撤销
  feishu/events.js         飞书事件归一化（消息 / 卡片回调 / 被引用消息摘要）
  feishu/connection.js     长连接（pingTimeout 看门狗、握手超时、重连回调）
  feishu/outbound.js       发消息 / 回复 / 换卡 / 传图 / 读消息 / 机器人身份
  host/message-handler.js  入站消息：owner/群聊门禁 → 命令 → 路由 → 速记或跑一轮
  host/card-actions.js     卡片回调：速记开关、群接入、反问/审批、纠错转交、停止/撤回
  host/schedule-runner.js  定时任务到点：CLI 跑一轮，结果作为新卡片发出
  host/note-mode-ui.js     速记模式按钮、状态卡、/note on|off|status
  host/session.js          宿主 sessionController / workspaceRegistry 封装
  host/turn-runner.js      跑一轮：宿主优先、CLI 回退、会话归属、卡片收尾
  host/answer-cards.js     回答卡生命周期、工具汇总、图文混排、重启收尾
  host/session-events.js   宿主会话事件 → 轮次认领 / 工具计数 / 收尾
  host/group-gate.js       群聊门禁：@ 检测、白名单、确认卡接入
  host/quoted-context.js   引用回复：取被引用消息补上下文
  host/commands.js         /new /switch /stop /status /help（帮助与状态卡带速记入口）
  host/interactive-target.js 交互卡片发本会话还是 owner 私聊
  host/answerer-question.js  user-questions/request 应答（选项 + 自由文本）
  host/answerer-approval.js  approval/request 应答
  host/web-api.js          设置界面 HTTP 接口（状态 / 配置保存 / 重连 / 重置 owner）
  host/services.js         宿主服务取用与错误文案
client.js                  浏览器端设置页面（settings.section + plugins.bundle.config）
assets/icon.svg            插件图标（虎鲸主体 + 飞翼徽章）
locale/*.json              插件管理页标题与描述多语言包
```

## 已知限制

- 群聊按「群」一条会话（忽略话题 ID）；首次接入要求 owner 已经私聊过机器人（群聊不自举 owner）。支持接收图片/文件/语音等入站附件；发送图片支持回答内嵌与 `outbound.sendImage()`，还没有独立的发图工具。
- 反问支持选项与「单题自由文本」两种；多题且含自由文本的批次让给桌面。
- **插件重启 = 在跑的轮次作废**：启动时会把上次遗留的「排队中/处理中」卡片标成「已中断」，CLI 子进程也会随父进程一起结束。
- 速记模式窗口只存内存：插件重启即失效；窗口内每条消息都会写一条，误开时用 `/note off` 或逐条「撤销写入」。
- 卡片更新走 `PATCH /im/v1/messages/:id`（14 天窗口），没有用 cardkit 实体流式更新。
- 定时任务固定走 `dsh --profile headless` 子进程：不出现在桌面端作为宿主轮次，也没有回答卡的「停止」按钮；回答内嵌图片不会上传。
- 宿主轮次要等宿主发 `turn/end` 才收尾：如果宿主一直不发（进程卡住），卡片会停在「处理中」，直到插件重启把它标成「已中断」。
- 插件随 Desktop 生命周期运行；DSH 升级后请先跑一遍 `npm test` 与第四节的验证清单。
- 状态目录里会写一个 `instance.lock`：同进程的热重载残留实例会被新实例主动卸载；跨进程重复使用同一个 `DSH_HOME` 只能告警，仍需要你确保只开一个 host。

## 任意会话主动通知与引用回复（notify-outbox）

除定时任务外，任何 DSH 会话（或本机脚本）都可以让插件替它给飞书发通知，并保证「谁发的通知，用户引用回复时回到谁」。不需要在会话里再直连飞书 API。

1. 会话把一条 JSON 放进 `<DSH_HOME>/lark-copilot/notify-outbox/<任意名>.json`：

   ```json
   {
     "text": "【进度】三底模对照已出图",
     "sessionId": "session-…",
     "summary": "三底模对照已出图（可选，引用时展示）",
     "imagePath": "/abs/path/comparison.png"
   }
   ```

   - `text` 与 `imagePath` 至少给一个（都给时先发文本再发图）。
   - `sessionId` 写发通知的会话（agent 侧一般就是 `$DSH_SESSION_ID`）。
   - `chatId` 省略时用默认私聊：`LARK_COPILOT_NOTIFY_CHAT_ID`，或状态里第一条私聊绑定。
2. 插件实时监听发件箱目录（100ms 合并防抖，另带 30 秒保底扫描），用机器人身份发出，并把 `message_id → 来源会话` 记进 `state.json` 的 `notifications`。
3. 用户引用这条通知回复时：引用摘要直接取本地记录（不依赖 `im:message:readonly`），这一轮**回投给发通知的原会话**，而不是聊天绑定的那条。

命令行写通知：

```bash
node scripts/notify.mjs --text "【进度】..." --image /abs/path.png --session "$DSH_SESSION_ID"
```

注意：`scripts/notify.mjs` 只负责投递文件，真正发送与记来源由运行中的插件完成；插件代码变更后需要重启 DSH Desktop（或重载插件）才生效。通知快照上限：私聊与群聊**各自** 300 条，先进先出（超出后丢该桶里最早进库的那条）。

### 会话内直连：`feishu_notify` 工具

插件同时注册一个 Agent 工具 `feishu_notify`，任何会话可以直接调用它发飞书，不经过文件发件箱，也不用手写 JSON：

- 参数：`text`（正文）、`image_path`（图片绝对路径，可选）、`summary`（引用时展示的摘要，可选）、`chat_id`（目标会话，可选）。
- 发送走同一个出站句柄，`message_id → 调用方会话` 同样记进 `state.json` 的 `notifications`，所以用户引用这条消息回复时依旧回投到调用它的会话。
- 与发件箱的关系：工具直连是首选；发件箱留给「不方便调工具」的场景（本机脚本、外部进程）。
