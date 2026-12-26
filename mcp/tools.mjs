// MCP 管理与运行工具。
export const TOOLS = [
  {
    name: 'zcode_wait',
    description: '通过 operation_id 等待一次操作的通信结果。开发任务由 zcode_task_submit 等到交付，恢复任务用 zcode_task_inspect 的 view=wait 和 task_id 一并取回审查材料。',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      required: ['operation_id'],
      properties: {
        operation_id: { type: 'string', description: '操作回执中的 operation_id（op_ 开头）' },
        timeout_ms: { type: 'integer', minimum: 250, description: '省略使用宿主已配置的等待预算。已验证的长等待宿主在同一操作超时后续等使用完整预算。' },
        device: { type: 'string', description: '可选：仅用于核对（device_ref / 完整 device_mid / 完整 device_sid，须与 send 时一致，否则报 operation-device-mismatch）；省略时完全按句柄登记的目标等待，不受实例选择/环境默认影响' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_resolve_interaction',
    description: '回答 ZCode 会话里待处理的提问（pendingInteractions），permission 工具审批与 userInput 都可处理。先用 zcode_task_inspect(view=history) 加 include_state 取 interactionId 与可选项；答案必须在该交互的可选项内，否则返回 invalid-option 并附上可选项。permission 审批只能用 option_id（选审批的 optionId，如 allowOnce 的「允许一次」）。userInput（如 AskUserQuestion）四种答案恰好提供一种：option_id（选一个选项）、options（多选题的多个值，或多题表单每题一项）、text（自由文本）、action（整体动作）。其余 kind（workspaceHookReview/pluginInstall 等）不支持远程代答，返回 interaction-kind-unsupported。',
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
        device: { type: 'string', description: '可选：目标设备 device_ref / 完整 device_mid / 完整 device_sid（用 zcode_task_inspect(view=devices) 查看）；省略则用本实例 select 的设备或 transport 默认' },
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
        device: { type: 'string', description: '可选：目标设备 device_ref / 完整 device_mid / 完整 device_sid（用 zcode_task_inspect(view=devices) 查看）；省略则用本实例 select 的设备或 transport 默认' },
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
        device: { type: 'string', description: '可选：目标设备 device_ref / 完整 device_mid / 完整 device_sid（用 zcode_task_inspect(view=devices) 查看）；省略则用本实例 select 的设备或 transport 默认' },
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
        device: { type: 'string', description: '可选：目标设备 device_ref / 完整 device_mid / 完整 device_sid（用 zcode_task_inspect(view=devices) 查看）；省略则用本实例 select 的设备或 transport 默认' },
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
        device: { type: 'string', description: '目标设备：device_ref、完整 device_mid 或完整 device_sid（用 zcode_task_inspect(view=devices) 查看；不从默认设备推断）' },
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
        device: { type: 'string', description: '目标设备：device_ref、完整 device_mid 或完整 device_sid（zcode_task_inspect(view=devices) 查看）' },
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
    name: 'zcode_takeover_full_access',
    description: '把会话显式接管为完全访问（yolo）：后续工具调用不再弹审批。由 ZCode「应用控制」入口建的会话是 build 模式（远控建会话不能选模式），在它上面跑会触发审批——不想逐条批准就用本工具一次接管。空闲会话立即切换并返回 mode=yolo；会话已是 yolo 返回 already=true；运行中/有待答交互/队列未清/计划模式时桌面拒绝（session-busy），结束后再试。默认的 zcode_task_submit(auto_approve=true) 已逐条自动批准，本工具适合「这个会话整体交给我管」的场景。',
    inputSchema: { type: 'object', required: ['session_id'], additionalProperties: false,
      properties: {
        session_id: { type: 'string', description: '目标 ZCode 会话 ID' },
        device: { type: 'string', description: '可选：目标设备 device_ref / 完整 device_mid / 完整 device_sid' },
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

TOOLS.find(t=>t.name==='zcode_wait').inputSchema.properties.detail={type:'string',enum:['compact','standard','full']};
