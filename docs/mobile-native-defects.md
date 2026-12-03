# 原生手机远控改造：缺陷账本

模板：

```text
defectId / severity / relatedCases / foundAtSha:
reproductionInitialState / actions / observed / expected:
failureEvidence / classification / rootCause:
changedFiles / fixCommit / rerunCommand / rerunEvidence / closedAt:
```

等级：P0（串账号/设备/会话、丢输入、重复执行、越权、手机打断 Codex 连接）、
P1（无法发送/回答/审批/停止/切设备、Codex 被长等待阻塞、关键页面遮挡）、
P2（违反既定官方视觉/交互标准的非阻断问题）、ENV（环境/外部阻塞，不作为产品缺陷关闭依据）。

---

## 已登记缺陷

### DEF-001 · P1 · 维护控制器 sh() 对 capture=false 返回值取方法 → 真实窗口 start 必然失败

- defectId: DEF-001 / severity: P1 / relatedCases: RVT-08 / foundAtSha: 90cae03（2026-12-04 夹具验证发现）
- reproductionInitialState / actions: 用陈旧锁夹具（holderPid=已退出进程、候选未监听）触发
  `candidate-maintain.mjs start` 的接管路径；
- observed: 接管成功、生产容器被停、候选 hub 启动成功（hub.pid 写入）后，start 序列抛
  `Cannot read properties of null (reading 'trim')` → catch 走恢复：候选被杀、生产被复原。
  任何真实窗口的 start 都会在候选启动成功后同样崩溃——独占窗口永远无法建立。
- expected: 候选启动成功后应继续 healthz 检查并宣告窗口就绪。
- failureEvidence: 会话输出（2026-12-04 夹具 3）；生产容器 StartedAt 2026-12-03T21:54:42Z
  即该次自动恢复的 docker start 证据；恢复后业务验证 /v1/sessions 正常（total=156）。
- classification: 产品缺陷（工具代码）；rootCause: `sh()` 包装器对 execFileSync 返回值
  无条件 `.trim()`，而 stdio:'ignore'（capture:false）时 Node 返回 null。
- changedFiles: tools/candidate-maintain.mjs（sh() 只在 capture 时 trim；catch 增记 stack）
  / fixCommit: （本轮提交）/ rerunCommand: 真实窗口 start（见 RVT-08 重验记录）
- 附带发现：runbook 记载锁路径 `.local/mobile-native/<run-id>/maintain-lock-<run-id>.json`
  与实现（`.local/mobile-native/maintain-lock-<run-id>.json`）不一致，runbook 已更正。
- 附带教训（记入台账）：不得对真实工具跑 `start` 当作夹具——接管路径会执行完整真实序列。
  夹具只允许 recover/status 与 productionBefore=exited 的锁。
- closedAt: 61fd76c 修复后，真实窗口 start 成功（见 RVT-08 重验记录）——**已关闭**

### DEF-002 · P1 · 看门狗把短命 CLI 当窗口持有者 → 开窗 ~30s 后被自动拆除

- defectId: DEF-002 / severity: P1 / relatedCases: RVT-08 / foundAtSha: 61fd76c（2026-12-04 首次真实开窗发现）
- reproductionInitialState / actions: `candidate-maintain.mjs start` 成功开窗后退出（CLI 短命进程）；
  等待 ~30 秒。
- observed: 看门狗轮询 lock.holderPid（= 已退出的 CLI pid）判 false → 触发 recover：
  候选被杀（maintain-window.json watchdogUsed=true，closedReason=watchdog-or-manual），
  生产容器被恢复。窗口根本无法维持。
- expected: 窗口应保持打开直到 `stop` 或窗口上限；只有 holder 真正失联（非正常退出）才兜底。
- failureEvidence: maintain-window.json（watchdogUsed: true）+ 锁 closedAt 21:56:26（开窗后 16s）。
- classification: 产品缺陷（工具设计）；rootCause: 窗口持有者语义选错——应为长命守护进程，
  而非一次性 CLI 进程。
- changedFiles: tools/candidate-maintain.mjs（spawnKeeper 守护 + 5s 心跳；看门狗改判
  keeperPid+心跳新鲜度；recover 先落 closingAt 防竞态、先杀 keeper；status/keeper-alive 子命令）
- rerunCommand: 修复后重开真实窗口，观察 >60s 窗口仍存活
- closedAt: 2026-12-04 重开窗口 45s 后 keeperAlive=true/heartbeatFresh=true/candidateListening=true
  且生产保持 stopped——**已关闭**

### DEF-003 · P1 · broker.wrappedAgentChannel 被 Upstream 当包装函数调用 → 真实上游永远连接失败

- defectId: DEF-003 / severity: P1 / relatedCases: RVT-01 / foundAtSha: 61fd76c（2026-12-04 真实窗口内首次真实上游连接发现）
- reproductionInitialState / actions: 独占窗口内候选 hub 推送凭据后触发上游连接。
- observed: `[upstream] 连接失败（this.channelWrapper is not a function）` 无限重试；
  devices 接口 connected:false、会话列表不可用。
- expected: 上游经 broker 包装通道建立，Codex 数据层与手机网关共享订阅事实。
- failureEvidence: candidate-hub/hub.log（2026-12-04 窗口内连续重试日志）。
- classification: 产品缺陷；rootCause: 接口形状错配——broker.wrappedAgentChannel() 返回
  通道对象 {call,listen}，upstream.mjs #buildServices 却按包装函数
  `channelWrapper(name, raw)` 调用。单元测试未覆盖 server 级装配（只有内存内替身），
  形状错配只在真实对象相遇时爆发（RVT-01 同类问题的第 4 例）。
- changedFiles: hub/upstream.mjs（channelWrapper 按通道对象使用；抽出模块级
  buildAgentServices 供装配测试）+ test/upstream-shape.test.mjs（RVT-01b 装配契约测试：
  真实 broker+真实 ChannelClient/ChannelServer 全链路 echo 到桌面）
- rerunCommand: npm test（45 项）；真实窗口内候选 hub 重启后 devices connected=true
- closedAt: （待真实上游连通后关闭）

## 环境级限制（不属于产品缺陷，但影响验收表述）

### ENV-01 无 LLM 视觉通道

- foundAtSha: 4a4171a（2026-12-03）
- 现象：主会话与全部可用子代理通道（vision-inspector=individual GLM-5.3-Flash、
  c2v-reviewer=inherit、offpeak GLM-5.3）Read 图片一律返回
  "Media omitted ... model does not support image input"。
- 影响：PW-I 视觉对照、逐屏截图"实际查看"无法用 LLM 视觉完成。
- 处置：本地 OCR 结构化读取（`tools/screenshot-reader.swift` → `bin-derived/screenshot-reader`，
  macOS Vision，输出文本行+几何框+像素采样）作为截图查看方式；OCR+几何+像素可验证
  文本/顺序/截断/颜色值，不能替代审美级判断。涉及"官方视觉对照"的用例结论中
  明确标注 `visualMethod=ocr`；若取得视觉通道，此类用例需真视觉复核后才能改标 PASS。
- 状态：OPEN（环境限制，持续生效）

### ENV-02 桌面单窗口架构

- foundAtSha: 4a4171a（2026-12-03）
- 现象：ZCode 桌面无"新建窗口"入口（文件菜单仅 新建任务/打开工作区/关闭窗口），
  Cmd+N 无效；官方 webRemoteControlManager 按 windowId 管理桥但同一时刻只有一个窗口。
- 影响：计划 2.2.1（同机独立 QA 窗口）不可行；真实目标测试全部走 2.2.3 独占切换，
  每个真实窗口都是预声明维护间隔。
- 状态：OPEN（环境事实）
