// 通用 MCP 工具描述；旧客户端四工具名与参数保持兼容。
export const TOOLS = [
  {
    name: 'zcode_list_models',
    description: '列出桌面 ZCode 当前可用模型的完整 provider/model 标识与思考等级，供新建对话选模型。',
    inputSchema: { type: 'object', properties: { device: { type: 'string', description: '可选：目标设备 device_mid（用 zcode_list_devices 查看）；省略则用默认设备' } }, additionalProperties: false },
  },
  {
    name: 'zcode_create_session',
    description: '在指定桌面工作区新建持久会话并发送首条消息。先用 zcode_list_models 获取准确模型 ID；只调用一次，结果未知时先按返回的会话 ID 查询。',
    inputSchema: { type: 'object', required: ['workspace', 'model', 'text'], additionalProperties: false, properties: {
      workspace: { type: 'string', description: '桌面项目工作区绝对路径' },
      model: { type: 'string', description: '模型目录返回的 provider/model 完整标识' },
      effort: { type: 'string', description: '模型目录提供的思考等级，省略时用该模型默认值' },
      text: { type: 'string', description: '首条消息，会立即启动一次模型回复' },
      request_id: { type: 'string', description: '可选 UUID，用于确定预期会话 ID；不会自动重试' },
      device: { type: 'string', description: '可选：目标设备 device_mid（用 zcode_list_devices 查看）；省略则用默认设备' },
    } },
  },
  {
    name: 'zcode_status',
    description: '检查所选 direct / hub 连接、登录与桌面远控状态；不返回密钥。带 device 时返回该设备上下文。',
    inputSchema: { type: 'object', properties: { device: { type: 'string', description: '可选：目标设备 device_mid（用 zcode_list_devices 查看）；省略则用默认设备' } }, additionalProperties: false },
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
        device: { type: 'string', description: '可选：目标设备 device_mid（用 zcode_list_devices 查看）；省略则用默认设备' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_read_session',
    description: '读取 ZCode 某个会话最近的可见消息：用户与助手的正文、工具调用及状态、思考过程字数。会先唤醒闲置会话。',
    inputSchema: {
      type: 'object',
      required: ['session_id'],
      properties: {
        session_id: { type: 'string', description: 'ZCode 会话 ID，形如 sess_xxxxxxxx-…' },
        limit: { type: 'integer', description: '返回最近多少条消息，默认 20，最大 200' },
        full: { type: 'boolean', description: 'true 时返回未压缩的原始消息（含工具输入输出），内容可能很大' },
        include_state: { type: 'boolean', description: 'true 时附带权威运行状态：待回答交互（pending）与是否可停止（canStop）' },
        device: { type: 'string', description: '可选：目标设备 device_mid（用 zcode_list_devices 查看）；省略则用默认设备' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_send_message',
    description: '把一条消息发进 ZCode 的已有对话（由桌面 ZCode 自己的运行时执行）。可选等待 ZCode 的回复。mode=send 需会话空闲；queue 排队；guide 在回合进行中插话。会话正等待交互回答时返回 awaiting-input 并附上 pending 列表，先代答再发送。',
    inputSchema: {
      type: 'object',
      required: ['session_id', 'text'],
      properties: {
        session_id: { type: 'string', description: '目标 ZCode 会话 ID' },
        text: { type: 'string', description: '要发送的消息内容' },
        mode: { type: 'string', enum: ['send', 'queue', 'guide'], description: '投递方式，默认 send' },
        wait_seconds: { type: 'integer', description: '发送后最多等多少秒让 ZCode 回复，0 表示不等，最大 300' },
        device: { type: 'string', description: '可选：目标设备 device_mid（用 zcode_list_devices 查看）；省略则用默认设备' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_resolve_interaction',
    description: '回答 ZCode 会话里待处理的提问/审批（pendingInteractions）。先用 zcode_read_session 加 include_state 取 interactionId 与可选项；答案必须在该交互的可选项内，否则返回 invalid-option 并附上可选项。四种答案恰好提供一种：option_id（选一个选项）、options（多选题的多个值，或多题表单每题一项）、text（自由文本）、action（整体动作）。仅 permission 与 userInput 类可答。',
    inputSchema: {
      type: 'object',
      required: ['session_id', 'interaction_id'],
      properties: {
        session_id: { type: 'string', description: '目标 ZCode 会话 ID' },
        interaction_id: { type: 'string', description: '待回答交互 ID（来自 include_state 的 pending）' },
        option_id: { type: 'string', description: '选中的选项：permission 类用 pending.options 里的 optionId；表单题（pending.questions）用该题选项的 value 或 label' },
        options: { type: 'array', items: { type: 'string' }, description: '选中的多个选项（1–20 个）：多选题的多个 value，或多题表单每题一项；多题间选项值重复时写「题号:选项」（题号见 questions[].index）。未提到的题按跳过处理' },
        text: { type: 'string', description: '自由文本回答（最多 4096 字符）；单题表单里作为该题的自定义回答。permission 类不支持' },
        action: { type: 'string', enum: ['accept', 'decline', 'cancel'], description: 'userInput 类交互的整体动作（如整张表单拒绝）。permission 类不支持，请用 option_id' },
        device: { type: 'string', description: '可选：目标设备 device_mid（用 zcode_list_devices 查看）；省略则用默认设备' },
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
        device: { type: 'string', description: '可选：目标设备 device_mid（用 zcode_list_devices 查看）；省略则用默认设备' },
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
        device: { type: 'string', description: '可选：目标设备 device_mid（用 zcode_list_devices 查看）；省略则用默认设备' },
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
        device: { type: 'string', description: '可选：目标设备 device_mid（用 zcode_list_devices 查看）；省略则用默认设备' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_list_devices',
    description: '列出账号内的配对设备（device_mid、名称、在线状态、is_default）。省略 device 参数的会话工具默认操作 is_default 那台；direct 传输下只返回本机链接绑定的设备。',
    inputSchema: { type: 'object', properties: {
      device: { type: 'string', description: '可选：device_mid 或 device_sid——校验该设备属于账号（否则 device-not-found），并在回执的 device 字段标注它；列表仍为账号级' },
    }, additionalProperties: false },
  },
];

