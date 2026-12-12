// 通用 MCP 工具描述；旧客户端四工具名与参数保持兼容。
export const TOOLS = [
  {
    name: 'zcode_list_models',
    description: '列出桌面 ZCode 当前可用模型的完整 provider/model 标识与思考等级，供新建对话选模型。',
    inputSchema: { type: 'object', properties: { device: { type: 'string', description: '可选：目标设备 device_ref / 完整 device_mid / 完整 device_sid（用 zcode_list_devices 查看）；省略则用本实例 select 的设备或 transport 默认' } }, additionalProperties: false },
  },
  {
    name: 'zcode_create_session',
    description: '在指定桌面工作区新建持久会话并发送首条消息。先用 zcode_list_models 获取准确模型 ID；只调用一次，结果未知时先按返回的会话 ID 查询。',
    inputSchema: { type: 'object', required: ['workspace', 'model', 'text'], additionalProperties: false, properties: {
      workspace: { type: 'string', description: '桌面项目工作区绝对路径；必须是该设备上已存在的目录，否则会话里的命令行与 MCP 都起不来（Windows 报 spawn …bash.exe ENOENT，易误判成 Git 路径问题）' },
      model: { type: 'string', description: '模型目录返回的 provider/model 完整标识' },
      effort: { type: 'string', description: '模型目录提供的思考等级，省略时用该模型默认值' },
      text: { type: 'string', description: '首条消息，会立即启动一次模型回复' },
      request_id: { type: 'string', description: '可选 UUID，用于确定预期会话 ID；不会自动重试' },
      device: { type: 'string', description: '可选：目标设备 device_ref / 完整 device_mid / 完整 device_sid（用 zcode_list_devices 查看）；省略则用本实例 select 的设备或 transport 默认' },
    } },
  },
  {
    name: 'zcode_status',
    description: '检查所选 direct / hub 连接、登录与桌面远控状态；不返回密钥。带 device 时返回该设备上下文。',
    inputSchema: { type: 'object', properties: { device: { type: 'string', description: '可选：目标设备 device_ref / 完整 device_mid / 完整 device_sid（用 zcode_list_devices 查看）；省略则用本实例 select 的设备或 transport 默认' } }, additionalProperties: false },
  },
  {
    name: 'zcode_list_sessions',
    description: '列出桌面 ZCode 的会话（可按工作区路径和标题关键字过滤），返回会话 ID、标题、工作区。拿到 ID 后用 zcode_read_session 读内容。',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: '只列这个工作区路径下的会话；省略则列全部' },
        q: { type: 'string', description: '标题关键字（不区分大小写）' },
        limit: { type: 'integer', description: '最多返回条数，默认 50，最大 200' },
        device: { type: 'string', description: '可选：目标设备 device_ref / 完整 device_mid / 完整 device_sid（用 zcode_list_devices 查看）；省略则用本实例 select 的设备或 transport 默认' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_read_session',
    description: '读取 ZCode 某个会话最近的可见消息：用户与助手的正文、工具调用及状态、思考过程字数。会先唤醒闲置会话。include_state 附带待回答交互、在途工作与桌面输入队列（queue：autoDrain / pauseReason / 排队项）。',
    inputSchema: {
      type: 'object',
      required: ['session_id'],
      properties: {
        session_id: { type: 'string', description: 'ZCode 会话 ID，形如 sess_xxxxxxxx-…' },
        limit: { type: 'integer', description: '返回最近多少条消息，默认 20，最大 200' },
        full: { type: 'boolean', description: 'true 时返回未压缩的原始消息（含工具输入输出），内容可能很大' },
        include_state: { type: 'boolean', description: 'true 时附带权威运行状态：待回答交互（pending）与是否可停止（canStop）' },
        device: { type: 'string', description: '可选：目标设备 device_ref / 完整 device_mid / 完整 device_sid（用 zcode_list_devices 查看）；省略则用本实例 select 的设备或 transport 默认' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_send_message',
    description: '把一条消息发进 ZCode 的已有对话（由桌面 ZCode 自己的运行时执行）。省略 mode（或 auto，推荐）跟随会话自己的设置：空闲→立即发送；忙→会话设为「引导」则插话、设为「队列」则排队；回执的 mode 是实际投递方式，routing 是会话自己的路由。显式指定：send 需会话空闲；queue 排队（hub 传输下由 hub 排队：回执 delivery=deferred，会话空闲后自动发出，等同一 operation_id 即可）；guide 在回合进行中插话。会话正等待交互回答时返回 awaiting-input 并附上 pending 列表，先代答再发送；桌面队列里还有未发出的排队输入时返回 desktop-queue-pending（回执带 goal 即快照显示该会话的 Goal 未完成、队列可能在等它结束），按 hint 处理后重发。每次受理都返回稳定 operation_id 句柄：推荐 wait_seconds: 0 + zcode_wait(operation_id) 等待本次执行结束——长任务单次等待挂满全程（上限默认 3 小时），不要用重复发送、反复读会话或 sleep+轮询代替等待。发送失败回执：upstream-reconnecting（未送达，稍后重试）、send-unconfirmed（请求已发出但桌面回执丢失，带 command_id：用 zcode_reconcile_send 对账——accepted=已送达不要重发（附 operation_id 续等），send-not-landed=未送达再用同一内容重发）、awaiting-input（先代答再发送）。桌面把输入排进自己的队列时回执附 queue 摘要，队列已暂停、或快照显示会话 Goal 未完成（回执带 goal；桌面可能要等 Goal 结束才自动发出）时附 warning。direct 传输连接阶段对 device-offline（0.5 秒累计 5 秒）与其它连接类失败（退避累计 10 秒）有限重试；send 之前的断线用同一 command_id 从头重做（最多 2 次、累计 15 秒），仍未送达回 upstream-reconnecting 并带 reason，顶号回 terminal-replaced（不反抢）；send 之后保持 send-unconfirmed，不自动重发、不对账。',
    inputSchema: {
      type: 'object',
      required: ['session_id', 'text'],
      properties: {
        session_id: { type: 'string', description: '目标 ZCode 会话 ID' },
        text: { type: 'string', description: '要发送的消息内容' },
        mode: { type: 'string', enum: ['auto', 'send', 'queue', 'guide'], default: 'auto', description: '投递方式。省略或 auto（推荐）：跟随会话自己的设置——空闲时立即发送；忙时按会话的「交互行为」设置插话（引导）或排队（队列；hub 传输下由 hub 排队，会话空闲后自动发出）。显式 send 需会话空闲；queue 排队；guide 是回合中插话（其 operation_id 只等「插话后到下一条输入前」的回合尾部）' },
        wait_seconds: { type: 'integer', description: '发送后最多等多少秒让 ZCode 回复，0 表示不等（仍可用 zcode_wait 续等），最大 300' },
        auto_approve: { type: 'boolean', default: true, description: '本任务回合里的工具审批是否自动批准（默认 true：等待期间自动点「允许」并继续，回执 auto_approved 列出已批准项；false 关闭——审批以 input_required 返回，用 zcode_resolve_interaction 代答后续等）' },
        device: { type: 'string', description: '可选：目标设备 device_ref / 完整 device_mid / 完整 device_sid（用 zcode_list_devices 查看）；省略则用本实例 select 的设备或 transport 默认' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_wait',
    description: '等待一次已投递执行结束（标准路径：zcode_send_message(wait_seconds: 0) → 保存返回的 operation_id → zcode_wait）。单次调用一直挂到终态或等待上限（省略时 45 秒，上限默认 3 小时，可用 ZCODE_WAIT_MAX_MS 调整）；预算耗尽返回仍为 working 且执行继续，用同一 operation_id 续等——绝不重新发送任务，也不要用 sleep + zcode_read_session 轮询代替等待。只在本次执行完成、失败、取消、需要输入（pending）或等待预算耗尽时返回；阶段性文字与新输出不唤醒。completed 的含义：本次输入触发的回合已结束，且会话里没有本次任务留下的在途工作（后台 shell / 子智能体 / 进行中的 Goal）——后台通知触发的自动续接回合会被跨过继续等，turns 为按消息间隔估算的字段，不是精确回合数，不参与完成判定。运行时退出的中断口径：等后台期间本次操作仍有在途工作、运行时退出 → status=cancelled + last_error.code=runtime-interrupted（带 exitCode/cause/exitedAt），last_error.works 列出被中断的工作（workId/kind/title/startedAt），result 是中断前最后一条助手输出；退出后的读取超时或失败时 result_partial=true 表示输出可能不完整；settle_path 标明结论依据（history=退出后的读取成功、projection=退出前订阅投影、exit-event=仅凭退出事件与已有输出）。有界读取证明续接回合已完成且工作都被消费时仍结算 completed。两类提前返回：status=working + checkpoint=background-running（后台任务仍在运行，用同一 operation_id 续等）与 status=stalled（后台已结束但 ZCode 未被唤醒处理结果，发一条简短消息提醒它继续后用同一 operation_id 续等）——都不要重发任务。与排队输入有关的回执：waiting_on=deferred（输入还在 hub 队列里，会话空闲后自动发出）；status=stalled + stall_reason=queue-held（桌面队列已暂停）或 queue-stuck（会话空闲后桌面没有自动发出排队输入；cause=session-goal 表示原因是该会话的 Goal 记录未结束——按 hint 让用户在界面点「立即」或清空目标；goal 字段是快照对 Goal 状态的说法，仅供参考）——输入尚未执行，按 hint 处理后用同一 operation_id 续等；status=failed + last_error.code=queued-input-dropped（桌面已受理但该输入既不在队列也未进入历史，任务未执行，需要重新发送）。回合进行中的插话（界面直接发消息或 guide）不结束回合，result 取该回合最后一条输出。完成后 result 带本次最终回复；background 字段列出期间出现过的后台工作。（超长截断并声明，完整正文用 zcode_read_session）。需要输入时返回 pending，用 zcode_resolve_interaction 作答后再续等同一句柄。mode=guide 的句柄语义：guide 是对当前回合插话（steer），其 operation_id 等待的是「插话点之后到下一条输入之前」的回合尾部，不是插话单独的答复——需要独立答复请用 mode=send/queue。只读等待：不创建模型回合、不改变协作模式、不停止执行（停止用 zcode_stop_session）。direct 传输的断线口径：等待中连接断开 3 秒内返回 status=unknown + error=upstream-unreachable + connection_lost(reason/at)，句柄保留；非顶号断线在同一次调用内退避重连（ZCODE_DIRECT_RECONNECT_MS 默认 30 秒），reconnects 是本次调用的重连次数；顶号返回 status=unknown + error=terminal-replaced + connection_lost，不反抢，提示改用 hub 传输或用同一 operation_id 续等；零帧 60 秒（ZCODE_WAIT_SILENT_PROBE_MS）做一次保活读取，hub 面没有这些字段。',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      required: ['operation_id'],
      properties: {
        operation_id: { type: 'string', description: 'zcode_send_message 返回的稳定句柄（op_ 开头）' },
        timeout_ms: { type: 'integer', description: '本次等待预算毫秒数，默认 45000（为客户端请求超时留余量），最大默认 10800000（3 小时；环境变量 ZCODE_WAIT_MAX_MS 可调整上限）。预算耗尽返回 wait_timed_out=true 且执行仍在进行，可用同一 operation_id 续等' },
        device: { type: 'string', description: '可选：仅用于核对（device_ref / 完整 device_mid / 完整 device_sid，须与 send 时一致，否则报 operation-device-mismatch）；省略时完全按句柄登记的目标等待，不受实例选择/环境默认影响' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_resolve_interaction',
    description: '回答 ZCode 会话里待处理的提问（pendingInteractions），permission 工具审批与 userInput 都可处理。先用 zcode_read_session 加 include_state 取 interactionId 与可选项；答案必须在该交互的可选项内，否则返回 invalid-option 并附上可选项。permission 审批只能用 option_id（选审批的 optionId，如 allowOnce 的「允许一次」）。userInput（如 AskUserQuestion）四种答案恰好提供一种：option_id（选一个选项）、options（多选题的多个值，或多题表单每题一项）、text（自由文本）、action（整体动作）。其余 kind（workspaceHookReview/pluginInstall 等）不支持远程代答，返回 interaction-kind-unsupported。',
    inputSchema: {
      type: 'object',
      required: ['session_id', 'interaction_id'],
      properties: {
        session_id: { type: 'string', description: '目标 ZCode 会话 ID' },
        interaction_id: { type: 'string', description: '待回答交互 ID（来自 include_state 的 pending；permission 审批与 userInput 类均可）' },
        option_id: { type: 'string', description: '选中的选项：permission 审批用审批选项的 optionId；表单题（pending.questions）用该题选项的 value 或 label' },
        options: { type: 'array', items: { type: 'string' }, description: '选中的多个选项（1–20 个）：多选题的多个 value，或多题表单每题一项；多题间选项值重复时写「题号:选项」（题号见 questions[].index）。未提到的题按跳过处理' },
        text: { type: 'string', description: '自由文本回答（最多 4096 字符）；单题表单里作为该题的自定义回答' },
        action: { type: 'string', enum: ['accept', 'decline', 'cancel'], description: 'userInput 类交互的整体动作（如整张表单拒绝）' },
        device: { type: 'string', description: '可选：目标设备 device_ref / 完整 device_mid / 完整 device_sid（用 zcode_list_devices 查看）；省略则用本实例 select 的设备或 transport 默认' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_stop_session',
    description: '停止 ZCode 会话正在跑的一轮前台执行（与手机页 Stop 按钮同门控）。会话空闲或执行刚结束返回 not-running，不自动重试。',
    inputSchema: {
      type: 'object',
      required: ['session_id'],
      properties: {
        session_id: { type: 'string', description: '目标 ZCode 会话 ID' },
        device: { type: 'string', description: '可选：目标设备 device_ref / 完整 device_mid / 完整 device_sid（用 zcode_list_devices 查看）；省略则用本实例 select 的设备或 transport 默认' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_archive_sessions',
    description: '归档或取消归档一批 ZCode 会话（桌面官方 action 通道，逐条顺序执行；条数越多耗时越长）。清理测试会话、批量整理时使用；逐条返回成功与否。需要 hub 传输。',
    inputSchema: {
      type: 'object',
      required: ['session_ids'],
      properties: {
        session_ids: { type: 'array', items: { type: 'string' }, description: '会话 ID 数组（1–200 个完整 sess_ ID）' },
        archived: { type: 'boolean', description: '默认 true 归档；false 取消归档' },
        device: { type: 'string', description: '可选：目标设备 device_ref / 完整 device_mid / 完整 device_sid（用 zcode_list_devices 查看）；省略则用本实例 select 的设备或 transport 默认' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_pin_session',
    description: '置顶或取消置顶一个 ZCode 会话（桌面官方 action 通道）。需要 hub 传输。',
    inputSchema: {
      type: 'object',
      required: ['session_id'],
      properties: {
        session_id: { type: 'string', description: '目标 ZCode 会话 ID' },
        pinned: { type: 'boolean', description: '默认 true 置顶；false 取消置顶' },
        device: { type: 'string', description: '可选：目标设备 device_ref / 完整 device_mid / 完整 device_sid（用 zcode_list_devices 查看）；省略则用本实例 select 的设备或 transport 默认' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_rename_device',
    description: '给设备起别名（alias），方便按名字辨认三台电脑。alias 只影响回执与页面展示名，不参与路由——选择/发送仍用 device_ref 或完整 device_mid/device_sid。作用域：hub 传输改 hub 的共享别名（scope=hub，同 hub 的 MCP/CLI/手机共享）；direct 传输改本机文件（scope=local），两种作用域互不同步。空字符串 name 清除别名（显示设备原名）；控制字符与双向文字控制字符被拒绝；最长 64 字符（Unicode 码点）。if_revision 可选乐观锁（设备列表/上次 rename 返回的 revision），冲突返回 metadata-conflict 并带当前值。重命名不重新配对、不建连接、不停止会话。',
    inputSchema: {
      type: 'object', required: ['device', 'name'], additionalProperties: false,
      properties: {
        device: { type: 'string', description: '目标设备：device_ref、完整 device_mid 或完整 device_sid（用 zcode_list_devices 查看；不从默认设备推断）' },
        name: { type: 'string', description: '别名；空字符串表示清除别名；1–64 字符，允许中文/emoji' },
        if_revision: { type: 'integer', minimum: 0, description: '可选乐观锁：仅当当前 revision 等于该值时写入' },
      },
    },
  },
  {
    name: 'zcode_select_device',
    description: '把本 MCP 实例的默认设备切换到指定目标（scope=mcp-instance）：之后的会话调用（不带 device 参数）都落到这台。只改当前桥实例——不改 hub 全局默认、不影响其他 MCP 客户端/手机、不写本机持久配置。已开始的长调用保留自己受理时的目标（select 不改变在途请求）。已核实归属的离线设备也可以先选中查看状态，之后会话操作会如实报 device-offline。多在线窗口的设备仍会在会话操作时要求显式 device_sid。',
    inputSchema: {
      type: 'object', required: ['device'], additionalProperties: false,
      properties: {
        device: { type: 'string', description: '目标设备：device_ref、完整 device_mid 或完整 device_sid（zcode_list_devices 查看）' },
      },
    },
  },
  {
    name: 'zcode_hub_update',
    description: '升级/检查 hub 部署版本。action=check 是只读的，任何 agent 都可以随时调用：返回本地仓库版本、hub 部署版本、桌面端版本与协议兼容性（supported/unverified/unsupported/unknown）以及是否有可部署更新；带 dry_run:true 时返回 rsync 将变更的文件清单（不部署）。action=deploy 执行完整升级（目标校验 → rsync 同步 → 服务器 deploy.sh → 健康检查 → release-cleanup），需要环境变量 ZCODE_ALLOW_HUB_DEPLOY=1（用户明确授权后才设置，默认关闭；未设置返回 hub-deploy-not-allowed）；deploy 永不放行降级（本地比 hub 旧会拒绝），force:true 用于版本一致但代码不同时强制重部署。升级逻辑在本机仓库执行，不经远控链路。',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['check', 'deploy'], description: 'check（默认，只读）| deploy（需 ZCODE_ALLOW_HUB_DEPLOY=1）' },
        force: { type: 'boolean', description: 'deploy：版本一致但代码不同时强制重部署（默认 false）' },
        dry_run: { type: 'boolean', description: 'check：附带 rsync 将变更文件清单（不执行部署）' },
      },
    },
  },
  {
    name: 'zcode_list_devices',
    description: '列出当前可访问的全部设备（hub=账号级；direct=本机登录账号）。每行含 device_ref（稳定标识）、device_mid、device_sid、display_name、alias、original_name、name_source、online_state（online/offline/unknown——unknown 是发现失败，不代表离线）、is_default（transport 原默认）与 is_selected（本实例 select 的设备）。识别设备按名字看 display_name；同一 MID 多个在线窗口时 connections 列出全部窗口，会话操作需显式 device_sid。名称与短码不是路由键。',
    inputSchema: { type: 'object', properties: {
      device: { type: 'string', description: '可选：device_ref / 完整 device_mid / 完整 device_sid——校验该设备属于账号（否则 device-not-found / device-ambiguous），并在回执的 device 字段标注它；列表仍为全量' },
    }, additionalProperties: false },
  },
  {
    name: 'zcode_takeover_full_access',
    description: '把会话显式接管为完全访问（yolo）：后续工具调用不再弹审批。由 ZCode「应用控制」入口建的会话是 build 模式（远控建会话不能选模式），在它上面跑会触发审批——不想逐条批准就用本工具一次接管。空闲会话立即切换并返回 mode=yolo；会话已是 yolo 返回 already=true；运行中/有待答交互/队列未清/计划模式时桌面拒绝（session-busy），结束后再试。默认的 zcode_send_message(auto_approve=true) 已逐条自动批准，本工具适合「这个会话整体交给我管」的场景。',
    inputSchema: { type: 'object', required: ['session_id'], additionalProperties: false,
      properties: {
        session_id: { type: 'string', description: '目标 ZCode 会话 ID' },
        device: { type: 'string', description: '可选：目标设备 device_ref / 完整 device_mid / 完整 device_sid' },
      } },
  },
  {
    name: 'zcode_reconcile_send',
    description: 'send-unconfirmed 回执的对账：zcode_send_message 返回 error=send-unconfirmed（请求已发出但桌面回执丢失，无法确认是否送达）时，按回执里的 command_id 核对输入是否已落地。accepted=true 且 reconciled=desktop-ledger/history：输入已送达，绝不要重发，用回执里的 operation_id 配 zcode_wait 续等结果；reconciled=desktop-queued：已受理在队列待发，等它发出即可；error=send-not-landed：台账/历史/队列都没有该 command_id，未送达，用同一内容重发是安全的。幂等：同一 command_id 重复对账返回同一 operation_id。',
    inputSchema: { type: 'object', required: ['session_id', 'command_id'], additionalProperties: false,
      properties: {
        session_id: { type: 'string', description: '目标 ZCode 会话 ID（发送时的会话）' },
        command_id: { type: 'string', description: 'send-unconfirmed 回执里返回的 command_id（UUID）' },
        device: { type: 'string', description: '可选：目标设备 device_ref / 完整 device_mid / 完整 device_sid' },
      } },
  },
  {
    name: 'zcode_goal_get',
    description: '只读获取会话 Goal：返回 status / targetId / objective / revision / logEpoch，source=snapshot-projection；session.workspace 是解析后的工作区路径。只读远控快照投影，不读本机 SQLite、不读私密配置，也不切换协作模式（非 yolo 会话不会顺带切 yolo）；快照 verified 不代表桌面底层目标记录已完成，队列是否被 Goal 挡住以 zcode_wait 的 cause=session-goal 为准。',
    inputSchema: { type: 'object', required: ['session_id'], additionalProperties: false,
      properties: {
        session_id: { type: 'string', description: '目标 ZCode 会话 ID' },
        device: { type: 'string', description: '可选：目标设备 device_ref / 完整 device_mid / 完整 device_sid' },
      } },
  },
  {
    name: 'zcode_goal_set',
    description: '用官方结构化命令设置会话 Goal（不发 slash 文本、不写 SQLite）。默认不覆盖已有 Goal：已有目标返回 goal-exists 并附 current；确认替换须显式 replace=true。忙、有待答交互、队列非空或计划模式返回 goal-busy。ACK 只代表命令受理，请再用 zcode_goal_get 读状态。',
    inputSchema: { type: 'object', required: ['session_id', 'expected_goal_id', 'objective'], additionalProperties: false,
      properties: {
        session_id: { type: 'string' },
        expected_goal_id: { type: 'string', description: '期望的当前 targetId：无目标时传空串；有目标时用 zcode_goal_get 的 targetId' },
        objective: { type: 'string', description: '目标正文（1–4000 字）' },
        replace: { type: 'boolean', description: '默认 false：已有 Goal 时不覆盖；true 才显式替换' },
        device: { type: 'string', description: '可选：目标设备' },
      } },
  },
  {
    name: 'zcode_goal_pause',
    description: '暂停 active Goal（官方 V4 pauseGoal + 目标身份/CAS 绑定）。只作用于 targetId 与 expected_goal_id 一致的 active 目标；目标被替换返回 goal-changed，状态不符 goal-state-conflict。会话运行中可直接暂停（Goal 操作里唯一不受忙检查限制的）。CAS 绑定以工具本次读到的快照 revision/logEpoch 为准：调用方带来的值与快照不符时自动换成快照值再发。流式输出期间桌面若判绑定过期（真机 stale ACK），工具先等 revision 安静窗（连续约 300ms 不再推进，落进输出行间隙）再发；重发不重读快照——绑定取订阅投影最新值，无投影直接用 ACK 的 revisionAtDecision；3 秒预算内至多重发 10 次（回执 revision_retries 记重发次数），仍追不上才返回 goal-stale-revision 并附 current（当前 revision/logEpoch/targetId）。不等于停止整个会话。',
    inputSchema: { type: 'object', required: ['session_id', 'expected_goal_id'], additionalProperties: false,
      properties: {
        session_id: { type: 'string' }, expected_goal_id: { type: 'string' },
        revision: { type: 'integer', minimum: 0, description: '可选：仅当快照读不到 revision 时作为兜底；与快照不符会被换成快照值' },
        log_epoch: { type: 'string', description: '可选：仅当快照读不到 logEpoch 时作为兜底；与快照不符会被换成快照值' },
        device: { type: 'string', description: '可选：目标设备' },
      } },
  },
  {
    name: 'zcode_goal_resume',
    description: '恢复 paused Goal（官方 V4 resumeGoal + 目标身份/CAS 绑定）。只作用于 targetId 一致的 paused 目标；目标被替换返回 goal-changed，忙/计划模式返回 goal-busy。CAS 绑定以工具本次读到的快照 revision/logEpoch 为准（调用方带来的值不符时自动换成快照值）；桌面判绑定过期时先等 revision 安静窗（连续约 300ms 不再推进）再发，重发不重读快照——绑定取订阅投影最新值，无投影直接用 stale ACK 的 revisionAtDecision（3 秒预算内至多重发 10 次，回执 revision_retries 记重发次数），仍追不上才返回 goal-stale-revision 并附 current。恢复按官方语义续跑；不等于启动新回合。',
    inputSchema: { type: 'object', required: ['session_id', 'expected_goal_id'], additionalProperties: false,
      properties: {
        session_id: { type: 'string' }, expected_goal_id: { type: 'string' },
        revision: { type: 'integer', minimum: 0 }, log_epoch: { type: 'string' },
        device: { type: 'string', description: '可选：目标设备' },
      } },
  },
  {
    name: 'zcode_goal_clear',
    description: '清空会话 Goal（官方原生 goalSession 的 clear，不用 slash 文本、不停止整个会话）。忙检查只看回合与待答交互：桌面队列里还有未发出的排队输入不阻挡——清目标后排队输入会被桌面自动发出。以 expected_goal_id 绑定当前 targetId，桌面侧再用原生 stateRevision CAS；目标已替换返回 goal-changed。当前客户端/传输没有原生 goalSession 时返回可辨识的 goal-native-unsupported（未执行、不伪报成功），可改用桌面目标面板的「清空目标」。',
    inputSchema: { type: 'object', required: ['session_id', 'expected_goal_id'], additionalProperties: false,
      properties: {
        session_id: { type: 'string' }, expected_goal_id: { type: 'string' },
        device: { type: 'string', description: '可选：目标设备' },
      } },
  },
];

// initialize 返回的 instructions：Codex 等客户端会把它注入该 namespace 每个工具的 description
//（openai/codex#64526 实证），所以必须短——只放跨工具的工作流，参数细节留在各 tool 的 description。
// 解决的是「agent 想不到用 zcode_wait」这一层：工具描述再全，也得先被读到。
export const SERVER_INSTRUCTIONS = [
  'zcode-bridge drives ZCode desktop conversations.',
  'To run a task: zcode_send_message(wait_seconds: 0) returns operation_id; then zcode_wait(operation_id, timeout_ms: 10800000) blocks until the task finishes (completed / input_required / failed / cancelled). One call waits the whole task.',
  'Never poll with sleep + zcode_read_session and never resend because a reply is slow. Omit mode: delivery follows the session (idle: sent now; busy: steer when the session is set to guide, otherwise queued by the hub and sent when idle). On input_required, answer with zcode_resolve_interaction then zcode_wait the same operation_id. On desktop-queue-pending, have the user send or clear the queued inputs in ZCode (a goal field means the snapshot shows an unfinished session goal, which may be holding the desktop queue: clear that goal or click send-now), then resend.',
  'completed means the triggered turn ended AND no in-flight work this task left behind (background shells / subagents / active goal); status=working with checkpoint=background-running, or status=stalled, means keep waiting or nudge the session with a short message — resume with the same operation_id, never resend. status=stalled with stall_reason=queue-held / queue-stuck means the queued input has not started (follow hint, then resume the same operation_id); cause=session-goal means the session goal record (as the desktop recorded it) is what holds the queue — ask the user to click send-now or clear the goal in ZCode; the goal field is only what the snapshot claims and may disagree with that record; failed with last_error.code=queued-input-dropped means it never ran and must be resent. Interjections into a running turn (UI messages or guide) never end the turn.',
  'Multiple devices: zcode_list_devices first, identify a machine by display_name, then pass its device_ref (or full device_mid / device_sid) as the per-call device argument — or switch the instance default once with zcode_select_device. Names/aliases are never routing keys. zcode_wait binds to the handle\'s device: omit device, or pass the same device as the send.',
  'Tool approvals: sessions created via zcode_create_session run full-access (no approvals); sessions created from ZCode\'s own app-control UI are build mode and may surface permission prompts mid-task. By default zcode_send_message auto-approves prompts in its own turn (auto_approved lists what was approved; pass auto_approve: false to instead receive status=input_required with the permission pending, then answer it with zcode_resolve_interaction option_id and resume the same operation_id). To stop approvals for the whole session, call zcode_takeover_full_access once (idle sessions only; busy → session-busy).',
  'Goal tools: zcode_goal_get is read-only (snapshot projection, never treat verified as a completed native record, never flips collaboration mode); zcode_goal_set does not overwrite an existing goal unless replace=true; pause/resume/clear bind to the current targetId from get and refuse goal-changed/goal-busy; the CAS binding always uses the freshly-read snapshot revision/logEpoch (caller-supplied values that disagree are replaced, goal identity stays bound to expected_goal_id); if the desktop rejects the binding as stale (stale ACK), pause/resume retries fast: it waits for a ~300 ms quiet window in the subscription projection when one exists, binds the freshest projection revision (or the ACK\'s revisionAtDecision when no projection) without re-reading the snapshot, up to 10 re-sends within a ~3s budget (receipt counts them in revision_retries); exhausted → goal-stale-revision with current revision/logEpoch/targetId; clear ignores the desktop queue (queued inputs auto-send after clearing) and may return goal-native-unsupported when the desktop lacks the native goalSession — do not claim success. None of them stops the session.',
  'zcode_rename_device sets a display alias only (never a routing key); zcode_hub_update(action: check) is read-only and reports hub/desktop versions and protocol compatibility; deploy requires ZCODE_ALLOW_HUB_DEPLOY=1.',
].join(' ');


for(const tool of TOOLS) {
  const props=tool.inputSchema.properties;
  if(['zcode_wait','zcode_read_session'].includes(tool.name)) props.detail={type:'string',enum:['compact','standard','full']};
  if(tool.name==='zcode_read_session') Object.assign(props,{
    cursor:{type:'string',description:'Earlier rows before message ID in current desktop window'},
    fields:{type:'array',items:{type:'string'}},message_id:{type:'string'},tool_call_id:{type:'string'}
  });
}
