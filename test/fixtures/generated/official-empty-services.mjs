// 生成物，勿手改——再生成：node tools/gen-official-empty-services.mjs
// 来源：zai-org/ZCode @ a4b4445141eb7d3b3e99eada9292775383bfc44e（与页面构建同批）
//   - createHomeOnlyWebRemoteControlServices：packages/web/src/main.tsx（经仓库逐字副本 web/src/remote/homeOnlyServices.ts）
//   - SERVICE_PROPERTY_CHANNELS：程序化解析 packages/client/src/remoteServiceAccess.ts + packages/services/src/**/contract.ts
// 用途：受控桌面夹具的默认服务层——未覆盖的服务按官方 home-only 空实现应答，
// 使夹具对官方 UI 的"未知成员"行为与官方一致，而不是各处 undefined。

export const PROVENANCE = {
  "repo": "zai-org/ZCode",
  "commit": "a4b4445141eb7d3b3e99eada9292775383bfc44e",
  "uiCopy": "web/src/remote/homeOnlyServices.ts"
};

/** 服务属性 → 通道名（官方 RemoteServiceAccess 装配）。 */
export const SERVICE_PROPERTY_CHANNELS = {
  "fileService": "file",
  "mediaPreviewService": "media-preview",
  "gitService": "git",
  "gitCheckpointService": "git-checkpoint",
  "systemService": "system",
  "terminalService": "terminal",
  "settingService": "setting",
  "onboardingRecordService": "onboarding-record",
  "credentialService": "credential",
  "broadcastService": "broadcast",
  "zcodeTaskService": "zcode-task",
  "windowControllerService": "window-controller",
  "zcodeAgentService": "zcode-agent",
  "remoteProjectService": "remote-projects",
  "taskGroupService": "task-groups",
  "projectService": "project",
  "zcodeSessionService": "zcode-session",
  "cuaPermissionService": "cua-permission",
  "conversationShareService": "conversation-share",
  "botsService": "bots",
  "fileWatcherService": "file-watcher",
  "oauthService": "oauth",
  "providerSettingsService": "provider-settings",
  "modelSelectionService": "model-selection",
  "sourceServerWorkspaceService": "source-server-workspace",
  "usageStatsService": "usage-stats",
  "codingPlanSubscriptionService": "coding-plan-subscription",
  "clientConfigService": "client-config",
  "clientScenesService": "client-scenes",
  "cloudContentService": "cloud-content",
  "marketingTouchService": "marketing-touch",
  "offPeakTaskService": "off-peak-task",
  "highspeedCardService": "highspeed-card",
  "skillsService": "skills",
  "skillSyncService": "skill-sync",
  "mcpSyncService": "mcp-sync",
  "genUiService": "gen-ui",
  "pluginUiBridgeService": "plugin-ui-bridge",
  "pluginUiSamplingService": "plugin-ui-sampling",
  "pluginUiAppToolsService": "plugin-ui-app-tools",
  "pluginSyncService": "plugin-sync",
  "userConfigSyncService": "user-config-sync",
  "pluginsService": "plugins",
  "pluginManagementService": "plugin-management",
  "subagentsService": "subagents",
  "commandsService": "commands",
  "hooksService": "hooks",
  "memoryService": "memory",
  "outputStyleService": "output-style",
  "settingsSyncService": "settings-sync",
  "feedbackService": "feedback",
  "promptAttachmentTransferService": "prompt-attachment-transfer",
  "windowProjectDirectory.projectService": "window-project",
  "windowProjectDirectory.remoteProjectService": "window-remote-projects",
  "windowProjectDirectory.changesService": "window-project-changes",
  "windowProjectDirectory.value": "provider-provisioning-target"
};

const resolveWebRemoteControlScreenLocale = (language) => language.toLowerCase().startsWith("zh") ? "zh-CN" : "en-US";
const emptyHomeOnlyEvent = () => ({ dispose() {
} });
function createUnsupportedHomeOnlyService(serviceName) {
  return new Proxy(
    {},
    {
      get: (_target, property) => async () => {
        throw new Error(
          `${serviceName}.${String(property)} is not available before a Web remote control workspace bridge is connected.`
        );
      }
    }
  );
}
function createEmptyHomeOnlyService(handlers) {
  return new Proxy(handlers, {
    get: (target, property) => {
      if (typeof property !== "string") {
        return void 0;
      }
      if (target[property]) return target[property];
      if (/^onDynamic[A-Z]/.test(property)) return () => emptyHomeOnlyEvent;
      if (/^on[A-Z]/.test(property)) return emptyHomeOnlyEvent;
      return async () => void 0;
    }
  });
}
function createHomeOnlyWebRemoteControlServices() {
  const unsupported = (channel) => async () => {
    throw new Error(
      `${channel} is not available before a Web remote control workspace bridge is connected.`
    );
  };
  const settingService = {
    get: async () => ({
      recentProjects: [],
      locale: resolveWebRemoteControlScreenLocale(navigator.language)
    }),
    update: async () => {
    },
    updateDataBaseDir: async () => {
    },
    // 个性化指令编辑的是桌面 Host 的 ~/.zcode/AGENTS.md；未连接 bridge 前没有本机 Host，明确报错。
    getUserInstructions: unsupported("settingService.getUserInstructions"),
    saveUserInstructions: unsupported("settingService.saveUserInstructions")
  };
  const emptyGitSummary = (workspacePath) => ({
    workspacePath,
    repoRoot: workspacePath,
    workspaceInRepoPath: ".",
    autoRefreshWatchPaths: [],
    branchName: null,
    trackingBranchName: null,
    headRefType: "branch",
    ahead: 0,
    behind: 0,
    isDirty: false,
    isGitAvailable: false,
    isRepository: false
  });
  const homeOnlyZCodeTaskService = createEmptyHomeOnlyService({
    initialize: async () => ({ available: false }),
    releaseWorkspacePreparation: async () => {
    },
    checkCodexConnectivity: async () => ({ ok: true }),
    listTasks: async () => [],
    listPinnedTaskIds: async () => [],
    listPinnedTasks: async () => [],
    listTaskList: async () => ({ items: [], total: 0, hasMore: false }),
    getTaskTokenUsage: async (params) => ({
      sessionId: params.taskId,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      modelRequestCount: 0,
      modelErrorCount: 0,
      inputBaselineBySource: {}
    }),
    listArchivedTasks: async () => [],
    getTaskSnapshot: async () => null,
    getTaskSnapshotWithEtag: async () => ({ snapshot: null }),
    getTaskSnapshotBody: async () => null,
    getTaskSnapshotRef: async () => null,
    getTaskSnapshotToolCallsSlice: async () => null,
    getTaskMeta: async () => null
  });
  return {
    fileService: {
      readdir: unsupported("fileService.readdir"),
      stat: unsupported("fileService.stat"),
      checkFilesExist: unsupported("fileService.checkFilesExist"),
      resolvePath: unsupported("fileService.resolvePath"),
      createDefaultWorkspace: unsupported("fileService.createDefaultWorkspace"),
      ensureConversationWorkspace: unsupported("fileService.ensureConversationWorkspace"),
      createScratchWorkspace: unsupported("fileService.createScratchWorkspace"),
      readTextFile: unsupported("fileService.readTextFile"),
      readMediaPreview: unsupported("fileService.readMediaPreview"),
      readFileRange: unsupported("fileService.readFileRange"),
      readBinaryPreview: unsupported("fileService.readBinaryPreview"),
      searchWorkspaceFiles: unsupported("fileService.searchWorkspaceFiles"),
      listWorkspaceFilesLength: unsupported("fileService.listWorkspaceFilesLength"),
      listWorkspaceFilesRange: unsupported("fileService.listWorkspaceFilesRange"),
      readWorkspaceFileSearchIgnore: unsupported("fileService.readWorkspaceFileSearchIgnore"),
      applyWorkspaceFileSearchIgnoreTransform: unsupported(
        "fileService.applyWorkspaceFileSearchIgnoreTransform"
      ),
      writeWorkspaceFileSearchIgnore: unsupported("fileService.writeWorkspaceFileSearchIgnore"),
      readDesignSourceFile: unsupported("fileService.readDesignSourceFile"),
      writeDesignSourceFile: unsupported("fileService.writeDesignSourceFile")
    },
    mediaPreviewService: createUnsupportedHomeOnlyService(
      "mediaPreviewService"
    ),
    gitService: createEmptyHomeOnlyService({
      getRepositorySummary: async (params) => emptyGitSummary(params.workspacePath),
      getWorkspaceRepositoryInfo: async () => ({ repositories: [] }),
      getLocalBranches: async () => ({ branches: [], currentBranch: null }),
      getChanges: async () => [],
      getIgnoredPaths: async () => [],
      getDiff: async () => ({ sections: [], files: [] }),
      getBranchComparison: async () => ({
        baseRef: null,
        headRef: null,
        comparisonLabel: null,
        changes: []
      }),
      getIdentity: async () => ({
        userName: null,
        userEmail: null,
        nameSource: null,
        emailSource: null,
        scopeLabel: null
      }),
      refresh: async () => ({ ok: true })
    }),
    gitCheckpointService: createUnsupportedHomeOnlyService(
      "gitCheckpointService"
    ),
    systemService: createUnsupportedHomeOnlyService("systemService"),
    terminalService: createUnsupportedHomeOnlyService("terminalService"),
    settingService,
    credentialService: createEmptyHomeOnlyService({
      load: async () => null
    }),
    broadcastService: createEmptyHomeOnlyService({
      send: async () => {
      }
    }),
    zcodeTaskService: homeOnlyZCodeTaskService,
    zcodeAgentService: createEmptyHomeOnlyService({
      initialize: async (params) => ({
        available: false,
        workspaceKey: params.workspaceIdentity?.trim() || params.workspacePath,
        reason: "ZCode agent service is not available before workspace bridge is connected."
      }),
      disposeAll: () => {
      }
    }),
    zcodeSessionService: createEmptyHomeOnlyService({
      initializeWorkspace: async (params) => ({
        available: false,
        workspaceKey: params.workspaceIdentity?.trim() || params.workspacePath,
        reason: "ZCode session service is not available before workspace bridge is connected."
      })
    }),
    // 分享发布首期只属于 desktop local host；Web 首页和 /remote 不建立独立发布权威。
    conversationShareService: createUnsupportedHomeOnlyService("conversationShareService"),
    promptAttachmentTransferService: createEmptyHomeOnlyService({
      stage: unsupported("promptAttachmentTransferService.stage"),
      adopt: async () => {
      },
      cancel: async () => {
      },
      cleanup: async () => {
      }
    }),
    botsService: createUnsupportedHomeOnlyService("botsService"),
    fileWatcherService: createEmptyHomeOnlyService({
      watch: async () => ({ dispose: () => {
      } })
    }),
    oauthService: createEmptyHomeOnlyService({
      getProviders: async () => [],
      getActiveProvider: async () => null,
      restoreCachedSession: async () => null,
      restoreCachedSessionState: async () => ({ status: "signed-out" }),
      restoreSession: async () => null,
      refreshToken: async () => {
      },
      logout: async () => {
      },
      logoutAll: async () => {
      },
      cancelPending: async () => {
      }
    }),
    providerSettingsService: createEmptyHomeOnlyService({
      getView: async () => ({ revision: 0, providers: [] }),
      refresh: async () => ({ revision: 0, providers: [] }),
      testModelConnectivity: async () => ({ results: [] })
    }),
    modelSelectionService: createEmptyHomeOnlyService({
      getView: async () => ({ revision: 0, providers: [] })
    }),
    sourceServerWorkspaceService: createUnsupportedHomeOnlyService("sourceServerWorkspaceService"),
    usageStatsService: createUnsupportedHomeOnlyService("usageStatsService"),
    codingPlanSubscriptionService: createUnsupportedHomeOnlyService("codingPlanSubscriptionService"),
    clientConfigService: createEmptyHomeOnlyService({
      getSnapshot: async () => ({
        pluginStoreOrder: null,
        zsrcUrl: null,
        uiPluginRecommendations: [],
        draftModelMigration: null
      })
    }),
    // 手机 Web 未连接 shared-host attachment 时禁止直连 scenes HTTP；返回空配置保持首页可用。
    clientScenesService: createEmptyHomeOnlyService({
      list: async () => ({ code: 0, msg: "", data: [] })
    }),
    // 闲时任务仅桌面本地（D13）；web home-only 环境按不支持处理。
    offPeakTaskService: createUnsupportedHomeOnlyService("offPeakTaskService"),
    highspeedCardService: createUnsupportedHomeOnlyService(
      "highspeedCardService"
    ),
    skillsService: createEmptyHomeOnlyService({
      list: async () => ({
        skills: [],
        capability: { userScopeAvailable: false, userScopeReason: "desktop_only" },
        diagnostics: []
      }),
      buildPromptContext: async ({ prompt }) => ({
        prompt,
        activatedSkillNames: []
      })
    }),
    skillSyncService: createUnsupportedHomeOnlyService("skillSyncService"),
    mcpSyncService: createUnsupportedHomeOnlyService("mcpSyncService"),
    pluginSyncService: createUnsupportedHomeOnlyService("pluginSyncService"),
    userConfigSyncService: createUnsupportedHomeOnlyService(
      "userConfigSyncService"
    ),
    pluginsService: createEmptyHomeOnlyService({
      list: async () => []
    }),
    // M5 ③-3：设置页插件管理仅桌面/远控 bridge 可用，Web 首页 fallback 明确报不可用。
    pluginManagementService: createUnsupportedHomeOnlyService(
      "pluginManagementService"
    ),
    subagentsService: createEmptyHomeOnlyService({
      list: async () => ({ agents: [], capability: { supported: false } })
    }),
    commandsService: createEmptyHomeOnlyService({
      list: async () => ({
        commands: [],
        userCommands: [],
        pluginCommands: [],
        capability: { userScopeAvailable: false, userScopeReason: "desktop_only" }
      }),
      setCommandEnabled: async () => void 0
    }),
    hooksService: createEmptyHomeOnlyService({
      loadHooks: async () => ({ hooks: [], hooksEnabled: false }),
      saveHooks: async () => void 0
    }),
    memoryService: createEmptyHomeOnlyService({
      loadMemory: async () => ({ memory: null }),
      listProjectMemories: async () => []
    }),
    outputStyleService: createEmptyHomeOnlyService({
      listStyles: async () => ({ styles: [] }),
      getUserStylesDirectory: async () => ({ path: "" })
    }),
    // Bugfix: feedbackService 成为统一服务接口后，Web 远控首页 fallback 也必须补齐。
    // 断开 bridge 时这里明确报不可用，避免类型通过但运行时误以为空反馈数据。
    feedbackService: createUnsupportedHomeOnlyService("feedbackService"),
    settingsSyncService: createUnsupportedHomeOnlyService("settingsSyncService")
  };
}
export {
  createHomeOnlyWebRemoteControlServices
};

