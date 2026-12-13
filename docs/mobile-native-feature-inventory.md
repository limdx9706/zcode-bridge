# 官方手机端（Web 远控壳）功能入口盘点

基线：`/private/tmp/zcode-web-build/repo` HEAD a4b44451（DEV-02 产出，2026-12-03）。
来源：官方源码逐文件核对（code-surveyor 全量报告）+ 官方页面 390×844 同状态截图（`.local/mobile-native/<run>/official-reference/`）。
路径约定：`web/src`=packages/web/src，`ui/src`=packages/ui/src，`shared/src`=packages/shared/src，
`client/src`=packages/client/src，`desktop/src`=packages/desktop/src，`services/src`=packages/services/src。

## A. 页面/壳结构

手机壳路由入口 `/remote/v4`（`matchesWebRemoteControlRoutePath`，web/src/main.tsx:483-491），bootstrapWebApp 分流（main.tsx:1832-1850）：

```
浏览器入口 web/src/main.tsx bootstrapWebApp:1832-1905
├─ OAuth 回调页  main.tsx:295-310 (WebCallbackPage)
├─ 登录页       main.tsx:386-391 (WebLoginPage)
├─ 设备选择页   main.tsx:421-436 → web/src/web-remote-control/ui/webRemoteControlDeviceListPage.tsx:231-348
│   ├─ 在线/离线分组列表  DeviceListPage.tsx:290-303 (DeviceSection:114-177)
│   ├─ 多连接底部弹层 WebRemoteControlConnectionSheet  ui/webRemoteControlConnectionSheet.tsx:141-192
│   ├─ 账号行+切换账号  DeviceListPage.tsx:179-229 → ui/webRemoteControlSwitchAccountDialog.tsx(73行)
│   └─ 刷新按钮        DeviceListPage.tsx:261-273 / 空态刷新 321-331
├─ 连接中屏     main.tsx:826-838 → ui/webRemoteControlConnectingScreen.tsx（stages: connecting/authenticating/waiting/paired/reconnecting/suspended :65-76）
├─ 错误页       main.tsx:255-283 → ui/webRemoteControlFailureScreen.tsx:46-127（reason 分级 tone :15-36）
├─ 版本变更原生 modal  ui/webRemoteControlVersionNotice.tsx:8-59（main.tsx:875-895 装配，快捷键拦截 :890-895）
└─ 配对成功 bootstrapPairedSession  main.tsx:1756-1812
    ├─ 无可 bridge 工作区 → home-only Root  main.tsx:1673-1754 (renderExternalRelayHomeOnlyRoot, 空服务:547-816)
    └─ bridge Root        main.tsx:1541-1637 (renderExternalRelayRoot)
        └─ Root  ui/src/Root.tsx:152-206（Provider 嵌套 :166-205）
            └─ RootInner → RootShell  ui/src/root/RootShell.tsx:7-20（h-dvh + 全局 Dialog hosts）
                └─ RootWorkspaceContent → WorkspaceShellLayout
                    └─ WebRemoteControlMobileShell  ui/src/app-shell/WorkspaceShellLayout.tsx:2416-2645 (renderRemoteShell)
                        ├─ page=home  WebRemoteControlMobileShell.tsx:163-166
                        │   └─ renderTaskHome = renderWorkspaceSidebar  WorkspaceShellLayout.tsx:2336-2412
                        │       └─ ProjectSidebar  ui/src/project-sidebar/index.tsx:74-431
                        │           ├─ 顶部导航（设备行+新建任务） ProjectSidebarNavigation.tsx:34-81
                        │           ├─ 列表头（搜索+视图切换）    ProjectSidebarListHeader.tsx:36-116
                        │           ├─ 任务/项目列表（4 种视图）   index.tsx:269-349（home-only 行 :271-272）
                        │           └─ 底栏（账号/用量/主题/语言/设置） WorkspaceSidebarFooter.tsx（index.tsx:352-370 挂载）
                        ├─ page=chat  WebRemoteControlMobileShell.tsx:167-243
                        │   ├─ 聊天顶条（返回+标题+主题菜单）    :172-188（主题菜单 :187）
                        │   ├─ renderChatHeader = WorkspaceHeader(simplifyForNarrowRemote)  WorkspaceShellLayout.tsx:2432-2496
                        │   ├─ chatContent = V4ChatPane → SessionPane  WorkspaceShellLayout.tsx:2578-2639
                        │   ├─ sidePaneContent = 右侧覆盖抽屉    WebRemoteControlMobileShell.tsx:203-230（WorkspaceShellLayout.tsx:2642 传 mobileOverlay）
                        │   ├─ chatOverlay = 会话内查找框        WorkspaceShellLayout.tsx:2497、1363
                        │   ├─ 切换工作区遮罩                    WebRemoteControlMobileShell.tsx:245-256
                        │   └─ 重连横幅（reconnecting）          :257-271
                        └─ 会话内弹层：V4InteractionDialogs（SessionPane.tsx:6605）、队列清空/保留确认框（ConversationComposer.tsx:3160-3196）
```

移动端断点：`matchMedia("(max-width: 767px)")`（WorkspaceShellLayout.tsx:140，同步 :1171-1197）。
home/chat 用 `history.state.zcodeMobilePage` 持久化导航（WebRemoteControlMobileShell.tsx:26-57、125-143）。
远控壳内 Automations/插件市场主视图被强制回落 chat（WorkspaceShellLayout.tsx:1484-1493）。

## B. 功能入口清单

### B1. 设备/连接层（main.tsx 入口 owner）

| 功能名 | 官方源码位置 | 触发入口 | 能力条件/gating | 备注 |
|---|---|---|---|---|
| 设备列表刷新 | web/src/main.tsx:427-429 → app/webRemoteControlEntry.ts:150-198 | 设备页刷新图标（DeviceListPage.tsx:261-273）、空态按钮（:321-331） | `disabled={view.loading}` | 失败显示 error 文案 :282-286 |
| 设备选择（单连接） | DeviceListPage.tsx:245-250 `openDevice` | 设备行点击（:142-172） | `disabled={!online \|\| !selectable}`（:146） | 单连接直连 `onSelect(only.device_sid)` |
| 窗口连接选择（多连接） | ui/webRemoteControlConnectionSheet.tsx:141-192；DeviceListPage.tsx:335-345 | 设备行 → BottomSheet，按 `created_at` 相对时间+尾部 6 位 sid 列出 | 同 admission（:140 注释） | `webRemoteControlEntry.ts:200 selectDevice` 接管 |
| 切换账号 | main.tsx:430-432 → webRemoteControlEntry.ts:355-360 | 账号行「切换」（DeviceListPage.tsx:179-229）；错误页 device-not-owned 主按钮（main.tsx:261-265、FailureScreen.tsx:103-113） | — | SwitchAccountDialog 确认后执行 |
| 错误页"选择其他设备" | main.tsx:267-276 → entry:279 `chooseOtherDevice` | 错误页 secondary 按钮 | 仅 `isWebRemoteControlRoute()` | |
| 版本守护/重载 | main.tsx:875-895（versionGuard）、ui/webRemoteControlVersionNotice.tsx:8-59 | 原生 modal「重新加载」 | `/remote/v4` 路径才在恢复时校验（main.tsx:873） | 阻断期间拦截全局快捷键 |
| 断线自动恢复 | main.tsx:1056-1134（recoverVisibleSession）、1035-1054（有界重试）、1414（超时映射 desktop-disconnected） | 无 UI（自动）；失败进错误页 | lifecycle visible/pageshow/online/resume（:1026-1027）；bridge 重建以 desktop `bridge-degraded`/丢帧为准（:1098-1108） | 超预算进终态错误页 |
| 手动重连工作区 | main.tsx:1392-1425 `reconnectWorkspace`（timeout 放宽）；ui/src/project-sidebar/HomeOnlyWorkspaceRows.tsx:12-141 | home-only 工作区行点击 | `switcher.reconnectWorkspace`（root/types.ts:48） | |

### B2. 手机 Home（任务/项目侧栏）

| 功能名 | 官方源码位置 | 触发入口 | 能力条件/gating | 备注 |
|---|---|---|---|---|
| 当前电脑/切换设备 | ui/src/project-sidebar/ProjectSidebarNavigation.tsx:40、ui/src/web-remote-control/WebRemoteControlDeviceHeader.tsx:9-36 | 侧栏首行 ghost 按钮 | 仅注入了 `deviceNavigation`（root/types.ts:28-33） | |
| 新建任务 | ProjectSidebarNavigation.tsx:41；ui/src/NewTaskButtonGroup.tsx:8-47 | 「新对话」按钮 | — | → `switcher.startDraft`（main.tsx:1618-1623、1738-1743）或 `openProjectDraft`（main.tsx:1639-1671） |
| 任务列表（4 视图） | project-sidebar/index.tsx:273-337；视图定义 ProjectSidebarListHeader.tsx:60-116 | ListFilter 菜单：projects/grouped/timeline/unread | — | pinned 置顶区在前（index.tsx:275-280、306-311） |
| 会话搜索（命令面板） | ProjectSidebarListHeader.tsx:50-59 → `onOpenCommandCenter`；ui/src/command-center/CommandCenterDialog.tsx:402 | 搜索图标（cmd+k） | — | |
| 打开任务/跨工作区跳转 | ui/src/project-sidebar/useProjectTaskNavigation.ts:88-114；ui/src/hooks/useWebRemoteControlTaskOpen.ts:38-135 | 任务行点击 | 跨工作区 `switcher.switchWorkspace(key,{taskId,...})`（types.ts:39-42） | 打开即 `markTaskRead`（useWebRemoteControlTaskOpen.ts:62-79） |
| 任务置顶/重命名/归档/标未读 | ui/src/TaskListItem.tsx:307（双击重命名）、376-394（归档）、429+（菜单）；ui/src/TaskListItemContextMenu.tsx:65-97 → TaskActionMenuContent；mutation：project-sidebar/task-mutation.ts:57-67 | 行右键/长按菜单、归档 inline 按钮 | 归档在 running 时禁用（TaskListItem.tsx:376-378） | 手机 App 原生动作同路径：ui/src/project-sidebar/useWebRemoteControlRendererActions.ts:64-105 |
| home-only 工作区行 | project-sidebar/HomeOnlyWorkspaceRows.tsx:12-141；useHomeOnlyWorkspaces.ts:9-41 | 行点击：可 bridge→switchWorkspace，否则 reconnectWorkspace | home-only（`service` 缺失）才渲染（index.tsx:239、271-272） | 列表由 relay `workspace-list-updated` 推送（main.tsx:1171-1174、907-929） |
| 项目创建 | project-sidebar/index.tsx:373-392（ProjectCreation）、:296（空态「新建」） | 「添加项目」 | `allowDeviceManagement={props.isDesktop === true}` → 手机 false（index.tsx:384） | 手机远控下由桌面 scratch 承接（useWebRemoteControlRendererActions.ts:34-58） |
| 项目编辑/远端项目选择/Worktree | index.tsx:393-425 | 项目行菜单 | worktree：`canManageWorktrees = isDesktop && !isWebRemoteControl`（index.tsx:113-115）→ 手机关闭 | |
| Automations / 插件市场 / nav.primary 插槽 | ProjectSidebarNavigation.tsx:43-80 | 侧栏按钮 | `!props.isWebRemoteControl` → **手机远控全部隐藏**（WorkspaceShellLayout.tsx:1484-1493） | |
| 底栏：账号/登录登出/用量/升级 | project-sidebar/index.tsx:352-370；WorkspaceSidebarFooter.tsx:247、287、431-432、436-440、450/458、480-482 | footer 菜单 | — | |
| 主题/语言切换 | WorkspaceSidebarFooter.tsx:327-365；手机聊天页 ui/src/WebRemoteControlThemeMenu.tsx:8-51 | footer / chat 顶条调色板 | 手机主题仅 system/zai-dark/zai-light（MOBILE_THEME_OPTIONS） | |
| 设置页 | index.tsx:223-225 → SettingsPage（Root.tsx:1521-1530、1567-1573） | footer 设置按钮 | `settingsLayerProps.isWebRemoteControl`（Root.tsx:1481-1495） | |
| 归档管理 | project-sidebar/ArchiveManagement.tsx:24-189 | 设置→归档 | — | `previewArchivedTaskDeletion`/`permanentlyDeleteArchivedTask`（task-mutation.ts:86-138） |
| 分享管理 | SettingsPage.tsx:2213-2218（SettingsShareManagement） | 设置→分享 | signedIn | 聊天内分享入口手机隐藏（WorkspaceHeaderActionSection.tsx:41-49） |

### B3. 会话页（chat）

| 功能名 | 官方源码位置 | 触发入口 | 能力条件/gating | 备注 |
|---|---|---|---|---|
| 返回 Home | ui/src/WebRemoteControlMobileShell.tsx:111-118、172-188 | 左箭头（含 popstate :129-143） | 仅 mobile viewport | |
| 发送 | ui/src/v4/ConversationComposer.tsx:2758-2778、2046-2063 | 发送按钮/Enter | `canSend`；`routingAllowsSend = draftMode \|\| (snapshot && mode!=="reject")`（:1455-1458） | 提交冻结配置 composerSubmissionConfig.ts:19-47 |
| 排队/插话路由 | ConversationComposer.tsx:1422、2065-2080 | 组合键/按钮 | requestedDelivery `startNow/queue/guide`（shared/src/zcode-protocol-v4/command.ts:148） | |
| choice 确认框 | ConversationComposer.tsx:2082-2100、3160-3196 | busy+held 提交后弹确认 | `heldQueueDisposition`+`expectedHeldQueueItemIds`（command.ts:156-159） | |
| 队列面板 | ui/src/v4/ConversationQueuePanel.tsx:23-131；装配 SessionPane.tsx:6350-6371 | 队列行按钮、拖拽 | 命令：sendQueuedNow/lockQueueItemEdit/releaseQueueItemEdit/editQueueItem/reorderQueueItem/deleteQueueItem/setAutoDrain/applyQueueItemsConfig（command.ts:270-311） | guide 项不进队列面板（pendingGuideProjection.ts:14-32） |
| 插话（guide）列表 | ui/src/v4/ConversationPendingGuideList.tsx:14-33；SessionPane.tsx:6833 | 投影渲染 | `delivery.admitted === "guide"`（pendingGuideProjection.ts:22） | |
| 停止 | ConversationComposer.tsx:2102-2109、2743-2757；Esc：composer/escapeStop.ts | 停止按钮/Esc | `showStopControl = canStop && !hasDraftToSubmit`（:1488） | stop 命令 command.ts:211-214 |
| 问题回答（userInput） | ui/src/v4/V4InteractionDialogs.tsx:124-137、206-260、307-344 | 弹窗选项/自由文本 | userInputRequestPayloadSchema（snapshot.ts:310-327） | 自动收场 hiddenGrace/visibleCountdown/snoozed（snapshot.ts:329-342；snooze 命令 command.ts:342-344） |
| 权限审批（permission） | snapshot.ts:270-292、254-262；V4InteractionDialogs.tsx:223 | 弹窗按钮 | modeSwitch/freeText/fullAccessOption | resolveInteraction 先到先得（command.ts:312-325） |
| workspaceHookReview / pluginInstall | snapshot.ts:347、V4InteractionDialogs.tsx:134-137、355-365 | 专用弹窗 | hookReview 固定走 Settings/Hooks | |
| 模型选择 | ui/src/v4/composer/V4ComposerToolbar.tsx:1-11；ConversationComposer.tsx:2690-2730 | 工具条模型触发器 | `modelLocked={highspeedCard!==null}`（:2716） | switchModelConfig command.ts:345-349 |
| 思考档位 | V4ComposerToolbar.tsx:18-20；ConversationComposer.tsx:2725 | 工具条档位控件 | reasoningLevel 进 ModelSelection | |
| 模式切换（plan/build/guarded/yolo） | ui/src/v4/composer/V4ComposerModeControls.tsx:42-56 | 工具条模式控件 | "只编辑草稿，不发切换命令"（:42） | switchCollaborationMode command.ts:350-354 |
| 附件上传 | ui/src/v4/composer/useComposerAttachments.ts、attachmentUpload.ts | 拖拽/粘贴/画板/文件事件 | web 无文件选择框（platform.selectFile→null，web/src/platform/index.ts:32-34）；经 promptAttachmentTransferService（client/src/remoteServiceAccess.ts:379-381） | 上传状态渲染 ConversationComposer.tsx:2303-2460 |
| 附件预览 | ConversationComposer.tsx:924-935、3117 | 点击附件 | image/video | |
| 工具详情展开 | ui/src/ToolCallBlocks/ToolLayout.tsx:111-137、ToolSummaryRow.tsx:179、301 | 工具行点击 | pendingApproval 指向 pendingInteractions（rows.ts:215-235） | |
| Goal/计划 | ui/src/v4/ConversationGoalBanner.tsx:11；SessionPane.tsx:6301-6310；PlanDetailSidePane.tsx | 横幅按钮 | sendGoalCommand/pauseGoal/resumeGoal（command.ts:202-210、356-357） | |
| 状态面板 | ui/src/v4/ConversationStatusPanel.tsx；SessionPane.tsx:6279-6344 | Composer 上方 capsule | subagent/workflow 目录入口手机被砍（:6330-6343） | backgroundWorks 协议 snapshot.ts:400-419 |
| 终端 | ui/src/WorkspaceHeaderSections/WorkspaceHeaderActionSection.tsx:62-70（窄屏远程**隐藏**）；频道在手机 allowlist（desktop/src/host/windowHostAttachmentRpcPolicy.ts:25-26）；terminalOwnerId main.tsx:1583 | 桌面 header（手机隐藏）；side pane 终端 tab | **手机无专用终端入口按钮**；能力面（频道+owner）已开放——原生改造可挂接 | owner 机制 windowHostAttachmentRpcPolicy.ts:218-313 |
| side pane 抽屉 | ui/src/app-shell/ 各 SidePane；装配 WorkspaceShellLayout.tsx:2198-2313、2642 | header 侧栏按钮 | `supportsEmbeddedBrowser={false}` → 无内嵌浏览器 | 抽屉覆盖时聊天表面 inert（WebRemoteControlMobileShell.tsx:105、190-201） |
| 会话内查找 | WorkspaceShellLayout.tsx:1363、2497 | 查找入口 | overlay pointer-events-auto | |
| slash 命令/mention | ConversationComposer.tsx:3074、3085-3088 | 输入框 | `@文件/#会话/$技能` 在 LexicalChatInput | |
| 分享（会话/选区） | 入口隐藏：WorkspaceHeaderActionSection.tsx:41-49；SessionPane.tsx:1039 | — | 手机仅 getCapabilities/getPreview 只读（windowHostAttachmentRpcPolicy.ts:46-48） | 手机端分享发布入口=无 |
| 语音输入 | ConversationComposer.tsx:2733-2742 | 麦克风按钮 | voiceInputService 仅 desktop base 创建（remoteServiceAccess.ts:294-300）→ **手机远控不可用** | |
| 草稿持久化 | ui/src/v4/composer/composerDraftStore.ts:192-212、332、356、52-126；main.tsx 恢复 :1765-1784 | 自动 | 按 `composerClientNamespace=mobile:<deviceMid\|\|deviceSid>` 隔离（main.tsx:1582、1647、1691） | 刷新经 `readComposerWorkspaceScope`+`readPendingTaskDraft` 恢复 |
| 断线重连 UI | WebRemoteControlMobileShell.tsx:257-271；project-sidebar/RemoteConversationDisconnected.tsx | 自动+横幅 | transport state `reconnecting` | 断线不清草稿（main.tsx:1122-1130） |

## C. 会话状态层（shared/src/zcode-protocol-v4/）

- **pendingInteractions（4 种）**：`kind: ["permission","userInput","workspaceHookReview","pluginInstall"]`（snapshot.ts:347），payload 判别联合 :352-357；`anchorRowId` null=会话级（:349）；`autoResolution` hiddenGrace/visibleCountdown/snoozed（:329-342），hookReview/pluginInstall 禁用 :367-376。permission payload：toolCallId/toolName/options(kind allowOnce/allowAlways/deny/custom)/freeText/modeSwitch/fullAccessOption（:270-292），上限 `MAX_PERMISSION_FEEDBACK_CHARS=4096`（:254）。userInput payload：prompt/freeText/options/questions/multiSelect/sensitive/answerDrafts（:302-327）。
- **inputRouting**：`mode: "startNow"|"enqueue"|"guide"|"reject"|"choice"`（snapshot.ts:172-179）；choice=held 确认；reject 禁发（ConversationComposer.tsx:1455-1458）；缺省 startNow（:1422）。逐动作可用性 `sessionActionAvailabilitySchema`（snapshot.ts:157-170）。Host 侧可信注入 `inputOrigin: mobile|desktop`（services/src/zcode-agent/zcodeAgentService.ts:7174-7177、7233-7237，按 clientMode 判定）。
- **queue**：`queueStateSchema {items, autoDrain, pauseReason}`（snapshot.ts:244-251）；`queueItemSchema` = conversationInputIntent + dispatch.state + editLock{editorId,clientId,inputOrigin}（:229-242）；「不持久化，CLI 进程死亡即丢」（:217）。队列命令全集 command.ts:270-311。
- **projection/revision**：`conversationSnapshotSchema`：seq=快照对齐水位、revision（:556-558）；rowsWindow 尾窗+游标（:511-520）。增量 `StatePatch` 键级整体替换、绝不深合并（delta.ts:4-68）；workflowRuns 例外按 (runId,siteId,ordinal) 键级增量（delta.ts:161-175）。客户端三铁律（snapshot 整体替换/断档不猜/base 同生共死）：ui/src/v4/conversationProjectionStore.ts:4-8；revision 单调守卫 :572；accepted-input 宽限 2s :53-58；subagent 独立 revision（snapshot.ts:446-460）。sessionControl：phase/canStop/stopState/activeWorks/lastError/apiRetry（:134-147）。
- **命令全集 34 个**（command.ts:89-384）：createSession、sendText、stop、stopSubagent、compact、forkAssistant、editUserQuery、retryTurn、setAssistantFeedback、sendQueuedNow、lock/release/edit/reorder/deleteQueueItem、applyQueueItemsConfig、setAutoDrain、resolveInteraction、respondWorkspaceHookReview、snoozeInteractionAutoResolution、switchModelConfig、switchCollaborationMode、setFollowupMode、pause/resumeGoal、cancelBackgroundWork、resumeWorkflowRun、startSavedWorkflow、amendWorkflowRunSettings、renameSession、deleteSession、discardSharedContext 等。

## D. services 装配

- **Root services 类型**：`services: IServiceAccessor`（ui/src/root/types.ts:56）。
- **手机两套装配（web/src/main.tsx）**：bridge Root：`openWorkspaceBridge`（:1427-1539）→ `connectWebRemoteControlWorkspaceBridgeServices`（webRemoteControlWorkspaceBridgeSession.ts:39-84，先接帧+校验 window-project-directory capability v1）→ `connectViaProtocol`（client/src/websocket.ts:102-113）→ 注册 remote session store（:86-115）。home-only Root：`createHomeOnlyWebRemoteControlServices`（main.tsx:547-816）约 40 个空/unsupported 代理。
- **服务代理全集**（client/src/remoteServiceAccess.ts:76-383）：fileService、mediaPreviewService、gitService、gitCheckpointService、systemService、terminalService、settingService、onboardingRecordService、credentialService、broadcastService、zcodeTaskService、windowControllerService、zcodeAgentService、remoteProjectService、taskGroupService、projectService、managedWorktreeService（可选）、zcodeSessionService、cuaPermissionService、conversationShareService、botsService、fileWatcherService、oauthService、providerSettingsService、modelSelectionService、sourceServerWorkspaceService、sourceServerManagementService/deviceSyncStateService/extensionsService/extensionViewsService/extensionGrantsService/voiceInputService/providerProvisioningStatusService（仅 desktop base :261-300）、usageStatsService、codingPlanSubscriptionService、clientConfigService、clientScenesService、cloudContentService、marketingTouchService、offPeakTaskService、highspeedCardService、skillsService、skillSyncService、mcpSyncService、genUiService、pluginUiBridgeService、pluginUiSamplingService、pluginUiAppToolsService、pluginSyncService、userConfigSyncService、pluginsService、pluginManagementService、subagentsService、commandsService、hooksService、memoryService、outputStyleService、settingsSyncService、feedbackService、promptAttachmentTransferService、windowProjectDirectory（可选 :157-169）。
- **手机白名单（服务面 gating 权威）**：desktop/src/host/windowHostAttachmentRpcPolicy.ts:21-78 `WEB_REMOTE_REPLAYABLE_ALLOWED_CHANNELS`（fail-closed；SkillSync/PluginSync/UserConfigSync 明确不进手机 :62-64；McpSync 按方法放行 :92-117）；Highspeed 本地 attachment 单独 5 方法（:177-196）；GenUi 只发 listState（:206-214）；远端 scope 补发 Feedback（:199-205）；终端 owner 页面级隔离（:218-313）。**hub 网关必须执行同一 allowlist。**
- **switcher 注入**：main.tsx:1596-1629（bridge）与 :1718-1746（home-only）构造。
- **浏览器端代理建立**：connectViaWebSocket（websocket.ts:62-100）→ SocketProtocol → ChannelClient + RemoteServiceAccess（:102-113）；acknowledged 帧协议 main.tsx:1476-1499。
- **platform**：createWebPlatform({externalWebRemoteControlProxy})（web/src/platform/index.ts:20-245）：canSelectFilePath:false、selectFile→null（:30-34）、平台方法代理到桌面（:35-114）、telemetry 仅 session_create+插件发现（:148-154）。
- **inputOrigin/clientMode**：host 按 `web-remote-replayable` 注入 envelope.inputOrigin="mobile"（zcodeAgentService.ts:7174-7177）。

## 未确认项（源码盘点范围外，验收时用行为验证）

- 手机端终端：无窄屏入口按钮；side pane 终端 tab 路径理论可达，是否真实可达待 PW-J03 验证。
- 语音输入手机可用性：推断 false（voiceInputService 仅 desktop base 创建），完整推导链未逐行验证。
- slash 面板触屏适配、队列拖拽（PointerSensor）触屏行为：行为验证范围。
