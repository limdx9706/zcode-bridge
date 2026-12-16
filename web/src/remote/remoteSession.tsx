// 候选页远控编排：官方 packages/web/src/main.tsx 手机分支（bootstrapExternalRelayWebRemoteControl，
// a4b44451）的 hub 适配版。结构、状态机、恢复链路与官方逐段对应；差异只在端口与少量 hub 事实：
//   1. relayWsUrl 指向 hub 的 /ws2/terminal（官方是 /api/v1/remote/ws2）；ticket 经 getToken 注入。
//   2. auth/devices/token 端口来自 ./ports.ts（hub 手机令牌 + /v1 接口），登录门为 hub 令牌页。
//   3. checkVersionOnRecovery 沿官方规则按路径推导：候选页路由为 /，与官方非 v4 路径行为一致。
//   4. OAuth 回调/分享页分支不存在于 hub 站点，onView 的 callback 视图渲染登录门兜底。
import { StrictMode } from "react";
import { createRoot, type Root as ReactRoot } from "react-dom/client";
import type { ComponentProps } from "react";
import {
  AppErrorBoundary,
  ensurePendingTaskDraft,
  readPendingTaskDraft,
  readComposerWorkspaceScope,
  Root,
  ZCodeIntlProvider,
  generateMobileDeviceFingerprint,
  setStreamClientId,
  setWebRemoteControlTerminalTransportState,
} from "@zcode/ui";
import {
  connectViaProtocol,
  createAcknowledgedWebRemoteControlRelayProtocol,
} from "@zcode/client";
import {
  WebRemoteControlFailure,
  type WebRemoteControlFailureReason,
  type WebRemoteControlPlatformMethod,
  type WebRemoteControlPlatformMethodArgsMap,
  type WebRemoteControlPlatformMethodResultMap,
  type WebRemoteControlPlatformRequestPayload,
  type WebRemoteControlPlatformResponsePayload,
  type WebRemoteControlWindowBootstrapResult,
  type WebRemoteControlWorkspaceBridge,
  type WebRemoteControlWorkspaceListResult,
  type WebRemoteControlMobileNavigationIntent,
  type WebRemoteControlTaskTarget,
  type WebRemoteControlWorkspaceSwitchOptions,
  type WebRemoteControlAppPayload,
  type WebRemoteControlExternalWorkspaceBridge,
  createWebRemoteControlConnectionRecoveryTimeoutFailure,
  resolveWebRemoteControlRelayWsUrl,
  resolveWebRemoteControlWorkspaceKey,
  WEB_REMOTE_CONTROL_WORKSPACE_RECONNECT_TIMEOUT_MS,
  sessionCreateTelemetrySchema,
  mobilePluginDiscoveryTelemetrySchema,
} from "@zcode/shared";
import {
  WebRemoteControlEntry,
  type WebRemoteControlEntryConnection,
  createWebRemoteControlBridgeRecoveryRunner,
  acceptWebRemoteControlBridgeInvalidation,
  resolveWebRemoteControlRecoveryTarget,
  getWebRemoteControlBridgeRecoveryRetryDelay,
  WebRemoteControlTerminalTransport,
  type WebRemoteControlTerminalTransportDiagnostic,
  type WebRemoteControlTerminalTransportState,
  createWebRemoteControlAppPayloadRequester,
  createWebRemoteControlRelayRequestRecovery,
  createWebRemoteControlLifecycleRecovery,
  collectWebRemoteControlMobileDeviceInfo,
} from "../../../web/src/web-remote-control/index.js";
import {
  WebRemoteControlDeviceListPage,
  WebRemoteControlLoadingScreen,
  type WebRemoteControlConnectingDevice,
  WebRemoteControlFailureScreen,
  resolveWebRemoteControlScreenLocale,
  showWebRemoteControlVersionNotice,
} from "../../../web/src/web-remote-control/views.js";
import {
  readKnownDevices,
} from "../../../web/src/web-remote-control/app/webRemoteControlKnownDevices.js";
import {
  connectWebRemoteControlWorkspaceBridgeServices,
  replayWebRemoteControlWorkspaceBridgeFrames,
  registerWebRemoteControlWorkspaceBridgeServices,
  type WebRemoteControlWorkspaceBridgeServiceRegistration,
} from "../../../web/src/web-remote-control/app/webRemoteControlWorkspaceBridgeSession.js";
import {
  createWebRemoteControlTaskViewPublisher,
} from "../../../web/src/web-remote-control/app/webRemoteControlTaskView.js";
import {
  markWebRemoteControlBridgeTaskRead,
  markWebRemoteControlTaskRead,
} from "../../../web/src/web-remote-control/app/webRemoteControlTaskRead.js";
import {
  createWebRemoteControlVersionGuard,
} from "../../../web/src/web-remote-control/app/webRemoteControlVersion.js";
import { createWebPlatform } from "../../../web/src/platform/index.js";
import { LoginGate } from "../pages/LoginGate";
import { DeviceListPageWithNaming } from "../pages/DeviceNameManager";
import { HubQueueProvider } from "./HubQueuePanel";
import { createHubAuthPort, createHubDevicePort, createHubTicketPort } from "./ports";
import { createHomeOnlyWebRemoteControlServices } from "./homeOnlyServices";

// 与官方一致：版本恢复校验按路由推导；候选站远控在 /，恢复时同样校验桌面版本
// （guard 的导航分支只在官方 /remote/v4 路径触发，hub 站点只消费校验结果，不做版本跳转）。
const checkVersionOnRecovery = window.location.pathname.replace(/\/+$/, "") === "/";

// 官方 main.tsx 本地定义：请求 ID 与失败构造。
function createWebRemoteControlRequestId(prefix: string): string {
  return `${prefix}-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`}`;
}

function toWebRemoteControlFailure(
  reason: WebRemoteControlFailureReason,
  message?: string,
): WebRemoteControlFailure {
  return { reason, message };
}
const toFailure = toWebRemoteControlFailure;

// 官方 webRemoteControlStorage 等价：访问 localStorage 本身可能抛错，交给调用方兜底。
const webRemoteControlStorage: Pick<Storage, "getItem" | "setItem"> = {
  getItem: key => window.localStorage.getItem(key),
  setItem: (key, value) => window.localStorage.setItem(key, value),
};

// 官方模块级初始化：首次渲染前就有稳定流式 clientId。
{
  setStreamClientId(generateMobileDeviceFingerprint());
}

type RootServices = Parameters<typeof Root>[0]["services"];
type WebRemoteControlWorkspaceListUpdateListener = (
  result: WebRemoteControlWorkspaceListResult,
) => void;

function isZhLocale(): boolean {
  return /^zh\b/i.test(navigator.language);
}

// ---------- 会话宿主：一个独立 React root 承载入口视图 / 配对加载页 / 桥接后的官方 Root ----------

export interface RemoteSessionOptions {
  /** 入口要求登录（未登录/切账号）时回调；宿主切回 hub 登录门。 */
  requestLoginView(): void;
}

export interface RemoteSessionHandle {
  start(): void;
  dispose(): void;
}

export function createRemoteSession(
  container: HTMLElement,
  options: RemoteSessionOptions,
): RemoteSessionHandle {
  const viewRoot: ReactRoot = createRoot(container);
  let disposed = false;
  // 当前连接绑定的队列目标只活在这个会话实例里；换代/登出即清空，不跨连接共享。
  let queueTarget: string | null = null;
  const setQueueTarget = (ref: string | null) => { queueTarget = ref; };
  const getQueueTarget = () => queueTarget;

  // 官方入口装配（main.tsx:395-435 的 hub 版）：设备/令牌端口来自 hub，登录门为 hub 令牌页。
  const hubAuth = createHubAuthPort({
    requestLoginView: options.requestLoginView,
    clearQueueTarget: () => setQueueTarget(null),
  });
  const remoteEntry = new WebRemoteControlEntry({
    auth: hubAuth,
    getHref: () => window.location.href,
    replaceHref: href => window.history.replaceState(window.history.state, "", href),
    storage: webRemoteControlStorage,
    locale: resolveWebRemoteControlScreenLocale(navigator.language),
    devices: createHubDevicePort(),
    subscribeVisible: listener => {
      const onVisibilityChange = () => {
        if (document.visibilityState === "visible") listener();
      };
      document.addEventListener("visibilitychange", onVisibilityChange);
      return () => document.removeEventListener("visibilitychange", onVisibilityChange);
    },
    token: createHubTicketPort(setQueueTarget),
    connect: connection => {
      void bootstrapExternalRelayWebRemoteControl(connection, viewRoot, remoteEntry, () => {
        options.requestLoginView();
        return true;
      }, getQueueTarget);
    },
    onView: view => {
      if (view.kind === "callback" || view.kind === "login") {
        renderLoginGate(viewRoot, remoteEntry, options);
      } else if (view.kind === "devices") {
        document.title = "ZCode - Web Remote Control";
        // R20-F：官方设备页 + 本项目命名入口包装（官方页面与连接选择弹层原样保留；
        // 改名成功后经 refreshDevices 刷新列表——同源 display_name，不重建桥）。
        const screenLocale = resolveWebRemoteControlScreenLocale(navigator.language);
        viewRoot.render(
          <DeviceListPageWithNaming
            locale={screenLocale.toLowerCase().startsWith("zh") ? "zh" : "en"}
            onRenamed={() => {
              void remoteEntry.refreshDevices();
            }}
          >
            <WebRemoteControlDeviceListPage
              view={view}
              onSelect={sid => remoteEntry.selectDevice(sid)}
              onRefresh={() => {
                void remoteEntry.refreshDevices();
              }}
              onSwitchAccount={() => {
                void remoteEntry.switchAccount();
              }}
              locale={screenLocale}
            />
          </DeviceListPageWithNaming>,
        );
      } else if (view.kind === "failure") {
        renderFailure(viewRoot, remoteEntry, view.failure);
      }
    },
  });

  return {
    start() {
      void remoteEntry.start();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      remoteEntry.dispose();
      setTimeout(() => viewRoot.unmount(), 0);
    },
  };
}

function renderLoginGate(
  viewRoot: ReactRoot,
  remoteEntry: WebRemoteControlEntry,
  options: RemoteSessionOptions,
): void {
  document.title = "ZCode - Web Remote Control";
  viewRoot.render(
    <StrictMode>
      <LoginGate
        onReady={() => {
          options.requestLoginView();
          // 登录门通过后回到官方入口状态机（令牌已在 localStorage，入口按已登录重启）。
          void remoteEntry.start();
        }}
      />
    </StrictMode>,
  );
}

function renderFailure(
  viewRoot: ReactRoot,
  remoteEntry: WebRemoteControlEntry,
  failure: WebRemoteControlFailure,
): void {
  document.title = "ZCode - Web Remote Control";
  viewRoot.render(
    <WebRemoteControlFailureScreen
      failure={failure}
      locale={resolveWebRemoteControlScreenLocale(navigator.language)}
      primaryActionLabel={
        failure.reason === "device-not-owned" ? (isZhLocale() ? "切换账号" : "Switch account") : undefined
      }
      secondaryAction={{
        label: isZhLocale() ? "选择其他设备" : "Choose another device",
        onClick: () => {
          void remoteEntry.chooseOtherDevice();
        },
      }}
      onReload={() => {
        if (failure.reason === "device-not-owned") void remoteEntry.switchAccount();
        else window.location.reload();
      }}
    />,
  );
}

// ---------- 配对后的会话编排（官方 bootstrapExternalRelayWebRemoteControl 的 hub 版） ----------

function logWebRemoteControlTaskReadFailure(
  error: unknown,
  target: { taskId: string; workspaceKey: string },
): void {
  console.warn("[remote-session] mark task read failed", { ...target, error });
}

async function markCurrentWebRemoteControlBridgeTaskRead({
  bridge,
  services,
  task,
}: {
  bridge: WebRemoteControlExternalWorkspaceBridge | WebRemoteControlWorkspaceBridge;
  services: RootServices;
  task: WebRemoteControlTaskTarget;
}): Promise<void> {
  const taskWorkspaceKey = resolveWebRemoteControlWorkspaceKey(task);
  if (
    bridge.kind === "external" &&
    resolveWebRemoteControlWorkspaceKey(bridge) !== taskWorkspaceKey
  ) {
    return;
  }
  if (typeof task.unreadAt !== "number") {
    return;
  }

  const result = await markWebRemoteControlTaskRead({
    service: services.zcodeTaskService,
    target: {
      taskId: task.taskId,
      workspacePath: task.workspacePath,
      ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
      expectedUnreadAt: task.unreadAt,
    },
  });
  if (!result.ok) {
    logWebRemoteControlTaskReadFailure(result.error, {
      taskId: task.taskId,
      workspaceKey: taskWorkspaceKey,
    });
  }
}

async function markOpenedWebRemoteControlBridgeTaskRead({
  bridge,
  expectedUnreadAt,
  services,
}: {
  bridge: WebRemoteControlExternalWorkspaceBridge | WebRemoteControlWorkspaceBridge;
  expectedUnreadAt?: number;
  services: RootServices;
}): Promise<void> {
  const result = await markWebRemoteControlBridgeTaskRead({
    bridge,
    expectedUnreadAt,
    service: services.zcodeTaskService,
  });
  if (!result.ok) {
    logWebRemoteControlTaskReadFailure(result.error, {
      taskId: bridge.initialTaskId ?? "unknown",
      workspaceKey: bridge.workspaceKey,
    });
  }
}

function seedStableWebRemoteControlClientId(deviceSid: string): void {
  const storageKey = `zcode-web-remote-client-id:${deviceSid}`;
  try {
    const existing = globalThis.localStorage?.getItem(storageKey)?.trim();
    if (existing) {
      setStreamClientId(existing);
      return;
    }
    const nextId = globalThis.crypto?.randomUUID?.() ?? generateMobileDeviceFingerprint();
    globalThis.localStorage?.setItem(storageKey, nextId);
    setStreamClientId(nextId);
  } catch {
    // iOS private mode 等环境可能禁用 localStorage；保留物理指纹 fallback。
    setStreamClientId(generateMobileDeviceFingerprint());
  }
}

function resolveHubRelayWsUrl(): string {
  // hub 差异点：官方默认 /api/v1/remote/ws2，候选 hub 是 /ws2/terminal（token 由 transport 注入）。
  return resolveWebRemoteControlRelayWsUrl({
    overrideUrl: `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}/ws2/terminal`,
  });
}

async function bootstrapExternalRelayWebRemoteControl(
  connection: WebRemoteControlEntryConnection,
  viewRoot: ReactRoot,
  remoteEntry: WebRemoteControlEntry,
  requestLogin: () => boolean,
  getQueueTarget: () => string | null,
): Promise<void> {
  if (connection.signal.aborted) return;
  const { params: relayParams, getToken } = connection;
  const terminalClientSessionId = createWebRemoteControlRequestId("terminal-page");
  seedStableWebRemoteControlClientId(relayParams.deviceSid);
  // 平台只是展示偏好：取本机按 MID 记住的记录，陌生设备显示通用电脑图标。
  const connectingDevice: WebRemoteControlConnectingDevice = {
    name: relayParams.deviceName,
    platform: relayParams.deviceMid
      ? readKnownDevices(webRemoteControlStorage).get(relayParams.deviceMid)?.platform
      : undefined,
  };
  // 只由入口 owner 负责取消连接并选设备；不能重启 start()，否则会自动连回最近设备。
  const deviceNavigation = {
    deviceName: relayParams.deviceName,
    devicePlatform: connectingDevice.platform,
    chooseOtherDevice: () => {
      if (!connection.signal.aborted) void remoteEntry.chooseOtherDevice();
    },
  };

  let bootstrapping = false;
  // 配对回调先于 sendReady({kind})：把业务决定延后一轮微任务，先看连接是否换代。
  let hasPairedOnce = false;
  let sendReadyKind: "same-socket" | "reconnected-socket" | null = null;
  let staleBridgeOnPair = false;
  let pairGeneration = 0;
  let retryOnPairedSocket = false;
  const PAIRED_REOPEN = "paired-reopen:";
  let ready = false;
  let terminated = false;
  let isPageUnloading = false;
  let terminalTransportState: WebRemoteControlTerminalTransportState = "idle";
  let currentWorkspaceKey: string | undefined;
  let currentTaskId: string | undefined;
  let currentRecoveryId: string | undefined;
  let bridgeRecoveryRetryAttempt = 0;
  let bridgeRecoveryRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let nextBridgeGeneration = 0;
  let disposeVersionNotice: (() => void) | undefined;
  const versionGuard = createWebRemoteControlVersionGuard({
    requestBootstrap: () => requestBootstrap(),
    onAccepted: result => {
      if (terminalTransportState === "paired") taskViewPublisher.seed(result.mobileTaskViewEpoch);
    },
    getUrl: () => window.location.href,
    isPageReady: () => ready,
    navigate: url => window.location.replace(url),
    onMismatch: version => {
      disposeVersionNotice = showWebRemoteControlVersionNotice(version, () => versionGuard.confirm());
    },
  });
  // 必须先于 Root 的全局捕获阶段快捷键注册；原生 modal 只能隔离背景元素，不能隔离 window listener。
  const blockVersionMismatchShortcuts = (event: KeyboardEvent) => {
    if (versionGuard.isBlocked()) event.stopImmediatePropagation();
  };
  window.addEventListener("keydown", blockVersionMismatchShortcuts, true);
  const disposeVersionInputGuard = () =>
    window.removeEventListener("keydown", blockVersionMismatchShortcuts, true);
  let activeRelayProtocol: ReturnType<typeof createAcknowledgedWebRemoteControlRelayProtocol> | undefined;
  let pendingRelayProtocol: typeof activeRelayProtocol;
  let pendingBridgeAbort: AbortController | undefined;
  let activeBridgeServiceRegistration: WebRemoteControlWorkspaceBridgeServiceRegistration | undefined;
  let sendMobileDiagnosticPayload:
    | ((payload: WebRemoteControlAppPayload & { zcode_type: "mobile-diagnostic" }) => void)
    | undefined;
  const workspaceListUpdateListeners = new Set<WebRemoteControlWorkspaceListUpdateListener>();

  const subscribeWorkspaceListUpdates = (listener: WebRemoteControlWorkspaceListUpdateListener) => {
    workspaceListUpdateListeners.add(listener);
    return () => {
      workspaceListUpdateListeners.delete(listener);
    };
  };

  const normalizeWorkspaceListResult = (
    result: WebRemoteControlWorkspaceListResult,
  ): WebRemoteControlWorkspaceListResult => ({
    ...result,
    activeWorkspaceKey: result.activeWorkspaceKey ?? currentWorkspaceKey,
    activeTaskId: result.activeTaskId ?? currentTaskId,
  });

  const applyWorkspaceListUpdated = (result: WebRemoteControlWorkspaceListResult) => {
    const normalized = normalizeWorkspaceListResult(result);
    for (const listener of workspaceListUpdateListeners) {
      listener(normalized);
    }
  };

  const sendMobileDiagnostic = (diagnostic: WebRemoteControlTerminalTransportDiagnostic) => {
    if (diagnostic.type === "socket-extensions") {
      return;
    }
    sendMobileDiagnosticPayload?.({
      zcode_type: "mobile-diagnostic",
      event: diagnostic.type,
      timestamp: diagnostic.timestamp,
      state: diagnostic.state,
      previousState: "previousState" in diagnostic ? diagnostic.previousState : undefined,
      pairStatus: "pairStatus" in diagnostic ? diagnostic.pairStatus : undefined,
      closeCode: "code" in diagnostic ? diagnostic.code : undefined,
      closeReason: "reason" in diagnostic ? diagnostic.reason : undefined,
      wasClean: "wasClean" in diagnostic ? diagnostic.wasClean : undefined,
      wasPaired: "wasPaired" in diagnostic ? diagnostic.wasPaired : undefined,
      visibilityState: diagnostic.visibilityState,
      online: diagnostic.online,
      hiddenDurationMs: diagnostic.hiddenDurationMs,
    });
  };

  const sendMobileFailureDiagnostic = (failure: WebRemoteControlFailure) => {
    sendMobileDiagnosticPayload?.({
      zcode_type: "mobile-diagnostic",
      event: "failure",
      timestamp: Date.now(),
      state: terminalTransportState,
      failureReason: failure.reason,
      failureMessage: failure.message,
      visibilityState: document.visibilityState,
      online: navigator.onLine,
    });
  };

  const mapBootstrapUnknownErrorToFailure = (error: unknown): WebRemoteControlFailure => {
    if (error && typeof error === "object" && "reason" in error) {
      return error as WebRemoteControlFailure;
    }
    if (
      error instanceof Error &&
      error.message === "Web remote control relay did not recover before timeout."
    ) {
      return toFailure(
        "desktop-disconnected",
        "Desktop did not recover the Web remote control session in time.",
      );
    }
    return toFailure("unexpected-error", error instanceof Error ? error.message : String(error));
  };

  const disposeConnection = () => {
    if (terminated) return;
    terminated = true;
    if (bridgeRecoveryRetryTimer) clearTimeout(bridgeRecoveryRetryTimer);
    bridgeRecoveryRetryTimer = undefined;
    versionGuard.dispose();
    disposeVersionInputGuard();
    disposeVersionNotice?.();
    activeBridgeServiceRegistration?.dispose();
    activeBridgeServiceRegistration = undefined;
    activeRelayProtocol?.dispose();
    activeRelayProtocol = undefined;
    pendingBridgeAbort?.abort();
    pendingBridgeAbort = undefined;
    pendingRelayProtocol?.dispose();
    pendingRelayProtocol = undefined;
    requester.dispose();
    transport.dispose();
    lifecycle.dispose();
    window.removeEventListener("beforeunload", disposeConnection);
    connection.signal.removeEventListener("abort", disposeConnection);
  };

  const renderBootstrapFailure = (failure: WebRemoteControlFailure) => {
    if (terminated || versionGuard.isBlocked()) return;
    sendMobileFailureDiagnostic(failure);
    disposeConnection();
    connection.onFailure(failure);
  };

  const renderBootstrapError = (error: unknown) => {
    renderBootstrapFailure(mapBootstrapUnknownErrorToFailure(error));
  };

  let bootstrapPairedSession:
    | ((options?: { preferredWorkspaceKey?: string; preferredTaskId?: string }) => Promise<void>)
    | undefined;

  const isLifecycleRecoveryReason = (reason: string): boolean =>
    reason === "visible" || reason === "pageshow" || reason === "online" || reason === "resume";

  const clearBridgeRecoveryRetry = (): void => {
    if (bridgeRecoveryRetryTimer) clearTimeout(bridgeRecoveryRetryTimer);
    bridgeRecoveryRetryTimer = undefined;
    bridgeRecoveryRetryAttempt = 0;
    retryOnPairedSocket = false;
  };

  const scheduleBridgeRecoveryRetry = (): void => {
    if (bridgeRecoveryRetryTimer || terminated || isPageUnloading || versionGuard.isBlocked()) return;
    const delay = getWebRemoteControlBridgeRecoveryRetryDelay(bridgeRecoveryRetryAttempt);
    if (delay === null) {
      renderBootstrapFailure(
        createWebRemoteControlConnectionRecoveryTimeoutFailure(
          "Mobile connection did not rebuild the workspace bridge within the retry budget.",
        ),
      );
      return;
    }
    bridgeRecoveryRetryAttempt += 1;
    bridgeRecoveryRetryTimer = setTimeout(() => {
      bridgeRecoveryRetryTimer = undefined;
      // 配对 socket 仍健康时，重试也只在当前连接重开，不踢掉它。
      void recoverVisibleSession(retryOnPairedSocket
        ? `${PAIRED_REOPEN}bridge-rebuild-retry` : "bridge-rebuild-retry");
    }, delay);
  };

  const recoverVisibleSession = createWebRemoteControlBridgeRecoveryRunner(async reason => {
    if (isPageUnloading || terminated || versionGuard.isBlocked()) {
      return;
    }
    const preferredWorkspaceKey = currentWorkspaceKey;
    const preferredTaskId = currentTaskId;
    // 已在配对连接上时只重开工作区桥：recoverConnection 会主动断开这条好连接。
    const reopenOnPairedSocket = reason.startsWith(PAIRED_REOPEN);
    if (reopenOnPairedSocket) retryOnPairedSocket = true;
    const isBridgeRebuildRetry = reason.endsWith("bridge-rebuild-retry");
    if (!isBridgeRebuildRetry) {
      bridgeRecoveryRetryAttempt = 0;
      currentRecoveryId = createWebRemoteControlRequestId("recovery");
    } else {
      // 同一 degraded recovery flight 的 bridge open 每次换 bridge generation，但 recoveryId 保持不变。
      currentRecoveryId ??= createWebRemoteControlRequestId("recovery");
    }
    let requiresBridgeRebuild =
      !isLifecycleRecoveryReason(reason) || activeRelayProtocol?.isDegraded() === true;
    if (requiresBridgeRebuild) {
      activeRelayProtocol?.markDegraded();
    }
    bootstrapping = true;
    let transportRecovered = false;
    try {
      if (!import.meta.env.PROD) {
        console.info("[remote-session] recover terminal session", {
          reason,
          recoveryId: currentRecoveryId,
          currentWorkspaceKey: preferredWorkspaceKey,
          currentTaskId: preferredTaskId,
        });
      }
      if (reopenOnPairedSocket) transportRecovered = true;
      else {
        await transport.recoverConnection();
        transportRecovered = true;
      }
      if (!reopenOnPairedSocket && !requiresBridgeRebuild && activeRelayProtocol && !activeRelayProtocol.isDegraded()) {
        if (checkVersionOnRecovery) {
          try {
            await checkDesktopVersion();
          } catch (error) {
            if (!activeRelayProtocol.isDegraded()) throw error;
          }
        }
        // 短暂切后台不代表 bridge 失效；是否重建以 desktop 的 bridge-degraded 或本地 frame gap 为准。
        if (!activeRelayProtocol.isDegraded()) {
          currentRecoveryId = undefined;
          return;
        }
      }
      requiresBridgeRebuild = true;
      await bootstrapPairedSession?.({
        preferredWorkspaceKey,
        preferredTaskId,
      });
      clearBridgeRecoveryRetry();
    } catch (error) {
      if (!import.meta.env.PROD) {
        console.warn(
          "[remote-session] terminal recover timed out, keeping current page for retry",
          error instanceof Error ? error.message : String(error),
        );
      }
      if (!terminated && !isPageUnloading && transportRecovered && requiresBridgeRebuild) {
        scheduleBridgeRecoveryRetry();
      } else if (!terminated && !isPageUnloading) {
        transport.recoverInBackground();
      }
    } finally {
      bootstrapping = false;
    }
  });

  const renderLoading = (state: WebRemoteControlTerminalTransportState): void => {
    document.title = "ZCode - Web Remote Control";
    viewRoot.render(
      <WebRemoteControlLoadingScreen
        state={state}
        locale={resolveWebRemoteControlScreenLocale(navigator.language)}
        device={connectingDevice}
      />,
    );
  };

  renderLoading("connecting");

  const taskViewPublisher = createWebRemoteControlTaskViewPublisher(
    payload => !terminated && !versionGuard.isBlocked() && transport.sendPayload(payload),
  );
  const transport = new WebRemoteControlTerminalTransport({
    relayWsUrl: resolveHubRelayWsUrl(),
    deviceSid: relayParams.deviceSid,
    deviceMid: relayParams.deviceMid,
    appVersion: relayParams.appVersion,
    getToken,
    onRawTransportPayload: payload =>
      pendingRelayProtocol?.acceptPayload(payload) ||
      activeRelayProtocol?.acceptPayload(payload) ||
      false,
    onRawTransportFault: reasonCode => {
      pendingRelayProtocol?.markDegraded(reasonCode);
      activeRelayProtocol?.markDegraded(reasonCode);
    },
    onPayload: payload => {
      if (terminated) {
        return;
      }
      if (payload.zcode_type === "mobile-task-view-request") {
        taskViewPublisher.request(payload.epoch);
        return;
      }
      if (payload.zcode_type === "rpc-frame" || payload.zcode_type === "rpc-frame-ack") {
        if (!pendingRelayProtocol?.acceptPayload(payload)) activeRelayProtocol?.acceptPayload(payload);
        return;
      }
      if (requester.acceptPayload(payload)) {
        return;
      }
      if (payload.zcode_type === "workspace-list-updated") {
        applyWorkspaceListUpdated(payload.result);
        return;
      }
      if (payload.zcode_type === "bridge-degraded") {
        acceptWebRemoteControlBridgeInvalidation(
          pendingRelayProtocol,
          payload.bridgeSessionId,
          payload.reason,
        );
        acceptWebRemoteControlBridgeInvalidation(
          activeRelayProtocol,
          payload.bridgeSessionId,
          payload.reason,
        );
        return;
      }
      if (payload.zcode_type === "workspace-bridge-error") {
        if (
          pendingRelayProtocol &&
          payload.bridgeSessionId === pendingRelayProtocol.getBridgeSessionId()
        )
          pendingRelayProtocol.markDegraded(payload.reason);
        if (payload.bridgeSessionId === activeRelayProtocol?.getBridgeSessionId()) {
          // 失效通知不对应 pending request；先关闭 workspace RPC 门禁，让既有会话显示断线横幅。
          activeBridgeServiceRegistration?.dispose();
          activeBridgeServiceRegistration = undefined;
          acceptWebRemoteControlBridgeInvalidation(
            activeRelayProtocol,
            payload.bridgeSessionId,
            payload.reason,
          );
        }
        return;
      }
      if (payload.zcode_type === "app-error") {
        renderBootstrapFailure(toFailure(payload.reason, payload.error));
      }
    },
    onStateChange: state => {
      if (terminated || versionGuard.isBlocked()) {
        return;
      }
      const previousState = terminalTransportState;
      if (state === "waiting" && previousState === "paired") staleBridgeOnPair = true;
      taskViewPublisher.transportStateChanged(state, terminalTransportState);
      terminalTransportState = state;
      if (state !== "paired") versionGuard.invalidate();
      setWebRemoteControlTerminalTransportState(state);
      if (!ready) {
        renderLoading(state);
      }
      if (state !== "paired") {
        return;
      }
      pairGeneration += 1;
      const generation = pairGeneration;
      const decidePaired = () => {
        if (terminated || versionGuard.isBlocked() || pairGeneration !== generation) return;
        connection.onPaired();
        if (bootstrapping && pendingVersionCheck) return;
        // sendReady({kind}) 与本回调同一次同步调用、在其之后；微任务里已能判定连接换代。
        const kind = sendReadyKind;
        sendReadyKind = null;
        const needsReopen = staleBridgeOnPair || kind === "reconnected-socket";
        if (!needsReopen && ((activeRelayProtocol && !activeRelayProtocol.isDegraded()) || bootstrapping)) {
          if (!checkVersionOnRecovery) return;
          void checkDesktopVersion().catch(error => {
            if (!terminated && !versionGuard.isBlocked() && !bootstrapping && !staleBridgeOnPair) {
              void recoverVisibleSession("visible");
              if (!import.meta.env.PROD) console.warn("[remote-session] version check failed", error);
            }
          });
          return;
        }
        if (!bootstrapPairedSession) {
          return;
        }
        bootstrapping = true;
        if (needsReopen) {
          staleBridgeOnPair = false;
          // 已 paired：在该 socket 上重开一次目标桥，不调用会踢掉好连接的 recoverConnection。
          void recoverVisibleSession(`${PAIRED_REOPEN}${kind ?? "waiting"}`)
            .catch(error => {
              if (pairGeneration === generation) renderBootstrapError(error);
            })
            .finally(() => {
              bootstrapping = false;
            });
          return;
        }
        // 带上当前查看的 workspace / task（OBS-05）：后台恢复（recoverConnection 超窗后转
        // recoverInBackground）回到 paired 走的是这里；不带目标会按 desktop 的 mobileViewState
        // 落在首页草稿视图，而不是回到离线前所在的会话。首次配对没有目标，行为不变。
        void bootstrapPairedSession(
          currentWorkspaceKey
            ? { preferredWorkspaceKey: currentWorkspaceKey, preferredTaskId: currentTaskId }
            : undefined,
        )
          .catch(error => {
            if (pairGeneration === generation) renderBootstrapError(error);
          })
          .finally(() => {
            bootstrapping = false;
          });
      };
      // 初配照常走快路径；重新配对必须让 sendReady 的 kind 先记录换代。
      if (hasPairedOnce) queueMicrotask(decidePaired);
      else {
        hasPairedOnce = true;
        decidePaired();
      }
    },
    onFailure: failure => {
      renderBootstrapFailure(failure);
    },
    onError: error => {
      if (!import.meta.env.PROD) {
        console.warn("[remote-session] terminal transport error", error.message);
      }
    },
    onDiagnostic: diagnostic => {
      if (!import.meta.env.PROD) {
        console.info("[remote-session] terminal diagnostic", diagnostic);
      }
      sendMobileDiagnostic(diagnostic);
    },
    onSendReady: ({ kind }) => {
      if (versionGuard.isBlocked()) return;
      sendReadyKind = kind ?? null;
      if (!kind || (kind === "same-socket" && !staleBridgeOnPair)) {
        // 只有同一有效桥才重放原帧；标记降级的 adapter 本身也会拒绝重放。
        taskViewPublisher.flush();
        replayWebRemoteControlWorkspaceBridgeFrames({ activeRelayProtocol, pendingRelayProtocol });
        return;
      }
      // 换代或曾进入 waiting：同步关闭旧桥的发送与重放，撤销在途 bootstrap/开桥，
      // 旧请求失败不能卸载新页面；配对回调的恢复在下一轮微任务里只重建一次。
      staleBridgeOnPair = true;
      activeRelayProtocol?.markDegraded();
      activeBridgeServiceRegistration?.dispose();
      activeBridgeServiceRegistration = undefined;
      pendingBridgeAbort?.abort();
      pendingBridgeAbort = undefined;
      pendingRelayProtocol?.dispose();
      pendingRelayProtocol = undefined;
      requester.rejectAll(toFailure("desktop-disconnected", "Web remote control socket changed during recovery."));
    },
    reloadPage: () => {
      window.location.reload();
    },
  });
  sendMobileDiagnosticPayload = payload => transport.sendPayload(payload);
  const requester = createWebRemoteControlAppPayloadRequester({
    sendPayload: payload => !versionGuard.isBlocked() && transport.sendPayload(payload),
  });

  const requestAppPayload = requester.requestAppPayload;
  const requestWithRelayRecovery = createWebRemoteControlRelayRequestRecovery(() =>
    transport.recoverConnection(),
  );

  const requestBootstrap = async (): Promise<WebRemoteControlWindowBootstrapResult> => {
    const requestId = createWebRemoteControlRequestId("bootstrap");
    const response = await requestAppPayload(
      { zcode_type: "bootstrap-request", requestId, terminalClientSessionId },
      (payload): payload is Extract<WebRemoteControlAppPayload, { zcode_type: "bootstrap-response" }> =>
        payload.zcode_type === "bootstrap-response" && payload.requestId === requestId,
    );
    return response.result;
  };

  let pendingVersionCheck: Promise<WebRemoteControlWindowBootstrapResult | undefined> | undefined;
  const checkDesktopVersion = (): Promise<WebRemoteControlWindowBootstrapResult | undefined> => {
    if (pendingVersionCheck) return pendingVersionCheck;
    const readCurrentVersion = async () => {
      let result = await versionGuard.check();
      while (
        !result &&
        !terminated &&
        !versionGuard.isBlocked() &&
        terminalTransportState === "paired"
      ) {
        result = await versionGuard.check();
      }
      return result;
    };
    const request = requestWithRelayRecovery(readCurrentVersion, { recoverTimeout: true }).finally(
      () => {
        if (pendingVersionCheck === request) pendingVersionCheck = undefined;
      },
    );
    pendingVersionCheck = request;
    return request;
  };

  const requestPlatformMethod = async <K extends WebRemoteControlPlatformMethod>(
    method: K,
    args?: WebRemoteControlPlatformMethodArgsMap[K],
  ): Promise<WebRemoteControlPlatformMethodResultMap[K]> => {
    const response = await requestWithRelayRecovery(() => {
      const requestId = createWebRemoteControlRequestId("platform");
      const request = {
        zcode_type: "platform-request",
        requestId,
        method,
        args,
      } as WebRemoteControlPlatformRequestPayload;
      return requestAppPayload(
        request,
        (
          payload,
        ): payload is Extract<WebRemoteControlPlatformResponsePayload, { zcode_type: "platform-response" }> =>
          payload.zcode_type === "platform-response" &&
          payload.requestId === requestId &&
          payload.method === method,
      );
    });
    const platformResponse = response as WebRemoteControlPlatformResponsePayload;
    if (!platformResponse.success) {
      throw new Error(platformResponse.error);
    }
    return platformResponse.result as WebRemoteControlPlatformMethodResultMap[K];
  };

  const listWorkspaces = async (): Promise<WebRemoteControlWorkspaceListResult> => {
    const requestWorkspaceList = async () => {
      const requestId = createWebRemoteControlRequestId("workspace-list");
      return requestAppPayload(
        { zcode_type: "workspace-list-request", requestId },
        (
          payload,
        ): payload is Extract<WebRemoteControlAppPayload, { zcode_type: "workspace-list-response" }> =>
          payload.zcode_type === "workspace-list-response" && payload.requestId === requestId,
      );
    };
    const response = await requestWithRelayRecovery(() => requestWorkspaceList(), {
      recoverTimeout: true,
    });
    return normalizeWorkspaceListResult(response.result);
  };

  const updateMobileViewState = async (workspaceKey: string, taskId?: string): Promise<void> => {
    currentWorkspaceKey = workspaceKey;
    currentTaskId = taskId;
    transport.sendPayload({
      zcode_type: "mobile-view-state-update",
      viewState: {
        activeWorkspaceKey: workspaceKey,
        ...(taskId ? { activeTaskId: taskId } : {}),
        updatedAt: Date.now(),
      },
      deviceInfo: collectWebRemoteControlMobileDeviceInfo({
        appVersion: relayParams.appVersion,
      }),
    });
  };

  const reconnectWorkspace = async (workspaceKey: string): Promise<void> => {
    const response = await requestWithRelayRecovery(() => {
      const requestId = createWebRemoteControlRequestId("workspace-reconnect");
      return requestAppPayload(
        {
          zcode_type: "workspace-reconnect-request",
          requestId,
          workspaceKey,
        },
        (
          payload,
        ): payload is Extract<WebRemoteControlAppPayload, { zcode_type: "workspace-reconnect-response" }> =>
          payload.zcode_type === "workspace-reconnect-response" &&
          payload.requestId === requestId &&
          payload.workspaceKey === workspaceKey,
        {
          timeoutMs: WEB_REMOTE_CONTROL_WORKSPACE_RECONNECT_TIMEOUT_MS,
        },
      );
    });
    if (!response.success) {
      throw new Error(response.error);
    }
    if (workspaceKey === currentWorkspaceKey && activeRelayProtocol?.isDegraded()) {
      await recoverVisibleSession(
        "workspace-reconnected",
        () => workspaceKey === currentWorkspaceKey && activeRelayProtocol?.isDegraded() === true,
      );
    }
  };

  const openWorkspaceBridge = async (
    workspaceKey: string,
    options?: WebRemoteControlWorkspaceSwitchOptions & {
      project?: Extract<WebRemoteControlAppPayload, { zcode_type: "workspace-bridge-open" }>["project"];
    },
  ): Promise<{
    bridge: WebRemoteControlExternalWorkspaceBridge;
    services: Awaited<ReturnType<typeof connectViaProtocol>>;
    relayProtocol: ReturnType<typeof createAcknowledgedWebRemoteControlRelayProtocol>;
    isCurrent: () => boolean;
  }> => {
    const bridgeSessionId = createWebRemoteControlRequestId("bridge");
    const bridgeGeneration = ++nextBridgeGeneration;
    pendingBridgeAbort?.abort();
    const bridgeAbort = new AbortController();
    pendingBridgeAbort = bridgeAbort;
    const isCurrent = () =>
      !terminated && !versionGuard.isBlocked() && bridgeGeneration === nextBridgeGeneration;
    const response = await requestWithRelayRecovery(() =>
      requestAppPayload(
        {
          zcode_type: "workspace-bridge-open",
          terminalClientSessionId,
          requestId: createWebRemoteControlRequestId("workspace-bridge"),
          bridgeSessionId,
          bridgeGeneration,
          ...(currentRecoveryId ? { recoveryId: currentRecoveryId } : {}),
          workspaceKey,
          ...(options?.taskId ? { taskId: options.taskId } : {}),
          ...(options?.taskHostId ? { taskHostId: options.taskHostId } : {}),
          ...(options?.fileTreeTaskId ? { fileTreeTaskId: options.fileTreeTaskId } : {}),
          ...(options?.project ? { project: options.project } : {}),
        },
        (
          payload,
        ): payload is Extract<WebRemoteControlAppPayload, { zcode_type: "workspace-bridge-ready" }> =>
          payload.zcode_type === "workspace-bridge-ready" &&
          payload.bridgeSessionId === bridgeSessionId,
      ),
    );
    if (!isCurrent() || bridgeAbort.signal.aborted) {
      throw new Error("Web remote control version changed before the workspace bridge was ready.");
    }
    currentRecoveryId = undefined;
    const relayProtocol = createAcknowledgedWebRemoteControlRelayProtocol({
      bridgeSessionId: response.bridge.bridgeSessionId,
      bridgeGeneration: response.bridge.bridgeGeneration,
      recoveryId: response.bridge.recoveryId,
      measureFrameBytes: frame => transport.measurePayloadBytes(frame),
      sendFrame: frame => {
        if (versionGuard.isBlocked()) return false;
        const result = transport.sendPayloadResult(frame);
        if (result.kind === "oversize") {
          throw new Error("remote.rpcFrame.envelopeTooLarge");
        }
        return result.kind === "sent";
      },
    });
    relayProtocol.onDegraded(fault => {
      if (activeRelayProtocol !== relayProtocol) return;
      if (!import.meta.env.PROD) {
        console.warn("[remote-session] raw relay bridge degraded", {
          bridgeSessionId: relayProtocol.getBridgeSessionId(),
          reasonCode: fault.reasonCode,
        });
      }
      // 已 paired 时旧桥失效只在该连接重开；未配对（挂起/后台）才走完整传输恢复。
      void recoverVisibleSession(
        terminalTransportState === "paired"
          ? `${PAIRED_REOPEN}${fault.reasonCode}` : fault.reasonCode,
      );
    });
    const services = await connectWebRemoteControlWorkspaceBridgeServices({
      relayProtocol,
      windowProjectDirectory:
        response.bridge.kind === "remote" &&
        response.bridge.capabilities?.windowProjectDirectory === true,
      activateTransport: () => {
        // 能力 RPC 必须先有收帧目标；服务与 Root 仍等就绪后才切换。
        pendingRelayProtocol = relayProtocol;
        return () => {
          if (pendingRelayProtocol === relayProtocol) pendingRelayProtocol = undefined;
        };
      },
      isCurrent,
      signal: bridgeAbort.signal,
    });
    const bridgeServiceRegistration = registerWebRemoteControlWorkspaceBridgeServices({
      bridge: response.bridge,
      services,
    });
    // 已读写入是打开 task 的伴随动作，不等待它完成，避免慢磁盘/远程 IO 阻塞 bridge 切换。
    void markOpenedWebRemoteControlBridgeTaskRead({
      bridge: response.bridge,
      expectedUnreadAt: options?.markTaskReadExpectedUnreadAt,
      services,
    });
    const previousRelayProtocol = activeRelayProtocol;
    const previousBridgeServiceRegistration = activeBridgeServiceRegistration;
    activeRelayProtocol = relayProtocol;
    taskViewPublisher.setBridge(response.bridge);
    if (pendingRelayProtocol === relayProtocol) pendingRelayProtocol = undefined;
    if (pendingBridgeAbort === bridgeAbort) pendingBridgeAbort = undefined;
    activeBridgeServiceRegistration = bridgeServiceRegistration;
    previousRelayProtocol?.dispose();
    previousBridgeServiceRegistration?.dispose();
    staleBridgeOnPair = false;
    currentWorkspaceKey = response.bridge.workspaceKey;
    currentTaskId = response.bridge.initialTaskId;
    await updateMobileViewState(response.bridge.workspaceKey, response.bridge.initialTaskId);
    if (!isCurrent()) throw new Error("Workspace bridge request was superseded.");
    return { bridge: response.bridge, services, relayProtocol, isCurrent };
  };

  const renderExternalRelayRoot = (
    services: Awaited<ReturnType<typeof connectViaProtocol>>,
    bridge: WebRemoteControlExternalWorkspaceBridge,
    initialNavigationIntent?: WebRemoteControlMobileNavigationIntent,
    initialTaskDraft?: ComponentProps<typeof Root>["initialTaskDraft"],
    initialSidebarFileTreeOpen = false,
  ) => {
    if (terminated || versionGuard.isBlocked()) return;
    ready = true;
    document.title = "ZCode - Web Remote Control";
    viewRoot.render(
      <AppErrorBoundary key={bridge.bridgeSessionId}>
        <HubQueueProvider target={getQueueTarget()}>
        <ZCodeIntlProvider
          settingService={services.settingService}
          broadcastService={services.broadcastService}
          preferSettingServiceLocale
        >
          <Root
            services={services}
            platform={createWebPlatform({
              externalWebRemoteControlProxy: {
                requestPlatformMethod,
                reportTelemetryEvent: event => {
                  const parsed = sessionCreateTelemetrySchema
                    .or(mobilePluginDiscoveryTelemetrySchema)
                    .safeParse(event);
                  if (parsed.success)
                    transport.sendPayload({ zcode_type: "telemetry-report", event: parsed.data });
                },
              },
            })}
            assistantCodeCommentCardsEnabled
            initialWorkspaceAbsPath={bridge.workspacePath}
            initialWorkspaceIdentity={
              bridge.kind === "remote" ? bridge.workspaceIdentity : undefined
            }
            initialTaskId={bridge.initialTaskId}
            initialTaskDraft={initialTaskDraft}
            composerClientNamespace={`mobile:${relayParams.deviceMid ?? relayParams.deviceSid}`}
            terminalOwnerId={bridge.terminalOwnerId}
            initialSidebarFileTreeOpen={initialSidebarFileTreeOpen}
            initialWebRemoteControlMobileNavigationIntent={initialNavigationIntent}
            webRemoteControlTerminalTransportState={terminalTransportState}
            initialWorkspaceLoadingFallback={
              <WebRemoteControlLoadingScreen
                state="paired"
                locale={resolveWebRemoteControlScreenLocale(navigator.language)}
                device={connectingDevice}
              />
            }
            restoreSession={false}
            allowOpenWorkspace={false}
            webRemoteControlWorkspaceSwitcher={{
              deviceNavigation,
              listWorkspaces,
              onWorkspaceListUpdated: subscribeWorkspaceListUpdates,
              openProjectDraft,
              switchWorkspace: async (workspaceKey, options) => {
                const initialNavigationIntent = options?.mobileNavigationIntent;
                const result = await openWorkspaceBridge(workspaceKey, options);
                renderExternalRelayRoot(
                  result.services,
                  result.bridge,
                  initialNavigationIntent,
                  undefined,
                  Boolean(options?.fileTreeTaskId || options?.openFileManager),
                );
              },
              markTaskRead: task =>
                markCurrentWebRemoteControlBridgeTaskRead({
                  bridge,
                  services,
                  task,
                }),
              startDraft: async (workspaceKey, options) => {
                const initialNavigationIntent = options?.mobileNavigationIntent;
                const result = await openWorkspaceBridge(workspaceKey, undefined);
                await updateMobileViewState(result.bridge.workspaceKey);
                renderExternalRelayRoot(result.services, result.bridge, initialNavigationIntent);
              },
              reconnectWorkspace,
              updateMobileViewState,
              updateMobileTaskView: async view => {
                taskViewPublisher.update(bridge, view);
              },
            }}
            preferDirectoryBrowser
            supportsEmbeddedBrowser={false}
            allowRemoteWorkspace={false}
          />
        </ZCodeIntlProvider>
        </HubQueueProvider>
      </AppErrorBoundary>,
    );
  };

  const openProjectDraft = async (
    request: NonNullable<ComponentProps<typeof Root>["initialTaskDraft"]>,
    navigation: "open" | "restore" = "open",
  ) => {
    const projectId = request.projectId ?? null;
    const pendingDraft =
      !projectId && (!request.hostId || request.hostId === "local")
        ? ensurePendingTaskDraft({
            clientNamespace: `mobile:${relayParams.deviceMid ?? relayParams.deviceSid}`,
            hostId: "local",
            projectId: null,
          })
        : null;
    const result = await openWorkspaceBridge(currentWorkspaceKey ?? "project-navigation", {
      project: {
        projectId,
        ...(request.hostId ? { hostId: request.hostId } : {}),
        ...(pendingDraft
          ? { draftId: pendingDraft.draftId, reuseDraft: Boolean(pendingDraft.workspacePath) }
          : {}),
      },
    });
    renderExternalRelayRoot(
      result.services,
      result.bridge,
      navigation === "open" ? "chat" : undefined,
      {
        ...request,
        projectId,
        ...(pendingDraft ? { draftId: pendingDraft.draftId } : {}),
      },
    );
  };

  const renderExternalRelayHomeOnlyRoot = async (
    workspaceKey: string,
    taskId?: string,
  ): Promise<void> => {
    if (terminated || versionGuard.isBlocked()) return;
    currentWorkspaceKey = workspaceKey;
    currentTaskId = taskId;
    await updateMobileViewState(workspaceKey, taskId);
    document.title = "ZCode - Web Remote Control";
    if (terminated || versionGuard.isBlocked()) return;
    // 与 bridge Root 一致：Root 挂载后由其自身横幅展示断线状态；ready 先置位防抖动重挂。
    ready = true;
    viewRoot.render(
      <AppErrorBoundary key={`home-only-${workspaceKey}`}>
        <HubQueueProvider target={getQueueTarget()}>
        <ZCodeIntlProvider>
          <Root
            composerClientNamespace={`mobile:${relayParams.deviceMid ?? relayParams.deviceSid}`}
            services={createHomeOnlyWebRemoteControlServices()}
            platform={createWebPlatform({
              externalWebRemoteControlProxy: {
                requestPlatformMethod,
                reportTelemetryEvent: event => {
                  const parsed = sessionCreateTelemetrySchema
                    .or(mobilePluginDiscoveryTelemetrySchema)
                    .safeParse(event);
                  if (parsed.success)
                    transport.sendPayload({ zcode_type: "telemetry-report", event: parsed.data });
                },
              },
            })}
            initialWorkspaceAbsPath={workspaceKey}
            initialTaskId={taskId}
            initialWebRemoteControlMobileNavigationIntent={undefined}
            webRemoteControlTerminalTransportState={terminalTransportState}
            initialWorkspaceLoadingFallback={
              <WebRemoteControlLoadingScreen
                state="paired"
                locale={resolveWebRemoteControlScreenLocale(navigator.language)}
                device={connectingDevice}
              />
            }
            restoreSession={false}
            allowOpenWorkspace={false}
            webRemoteControlWorkspaceSwitcher={{
              deviceNavigation,
              listWorkspaces: async () => ({
                ...(await listWorkspaces()),
                activeWorkspaceKey: currentWorkspaceKey,
                activeTaskId: currentTaskId,
              }),
              onWorkspaceListUpdated: subscribeWorkspaceListUpdates,
              openProjectDraft,
              switchWorkspace: async (nextWorkspaceKey, options) => {
                const initialNavigationIntent = options?.mobileNavigationIntent;
                const result = await openWorkspaceBridge(nextWorkspaceKey, options);
                renderExternalRelayRoot(
                  result.services,
                  result.bridge,
                  initialNavigationIntent,
                  undefined,
                  Boolean(options?.fileTreeTaskId || options?.openFileManager),
                );
              },
              startDraft: async (nextWorkspaceKey, options) => {
                const initialNavigationIntent = options?.mobileNavigationIntent;
                const result = await openWorkspaceBridge(nextWorkspaceKey, undefined);
                await updateMobileViewState(result.bridge.workspaceKey);
                renderExternalRelayRoot(result.services, result.bridge, initialNavigationIntent);
              },
              reconnectWorkspace,
              updateMobileViewState,
            }}
            preferDirectoryBrowser
            supportsEmbeddedBrowser={false}
            allowRemoteWorkspace={false}
          />
        </ZCodeIntlProvider>
        </HubQueueProvider>
      </AppErrorBoundary>,
    );
  };

  /** 恢复原任务时，新桥必须真的能读到该任务才切服务；超时/换代如实失败，交给有界重试。 */
  const confirmRecoveredBridgeReadable = async (
    services: Awaited<ReturnType<typeof connectViaProtocol>>,
    bridge: WebRemoteControlExternalWorkspaceBridge,
    relayProtocol: ReturnType<typeof createAcknowledgedWebRemoteControlRelayProtocol>,
    isCurrent: () => boolean,
  ): Promise<void> => {
    if (!bridge.initialTaskId) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        services.zcodeTaskService.getTaskMeta({
          workspacePath: bridge.workspacePath,
          taskId: bridge.initialTaskId,
          ...(bridge.kind === "remote" && bridge.workspaceIdentity
            ? { workspaceIdentity: bridge.workspaceIdentity } : {}),
        }).catch(() => null),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Workspace bridge read is not ready.")), 5000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    // pendingRelayProtocol 已被开桥流程收回；这里确认没有更新的 pending 桥抢走收帧路径。
    if (!isCurrent() || relayProtocol.isDegraded() || pendingRelayProtocol === relayProtocol) {
      throw new Error("Workspace bridge changed before its first read.");
    }
  };

  bootstrapPairedSession = async (options?: {
    preferredWorkspaceKey?: string;
    preferredTaskId?: string;
  }) => {
    const bootstrapResult = await checkDesktopVersion();
    if (!bootstrapResult || terminated || versionGuard.isBlocked()) return;
    const savedView = options?.preferredWorkspaceKey
      ? { activeWorkspaceKey: options.preferredWorkspaceKey, activeTaskId: options.preferredTaskId }
      : bootstrapResult.mobileViewState;
    const savedScope =
      savedView?.activeWorkspaceKey && !savedView.activeTaskId
        ? readComposerWorkspaceScope(
            savedView.activeWorkspaceKey,
            undefined,
            `mobile:${relayParams.deviceMid ?? relayParams.deviceSid}`,
          )
        : undefined;
    const pendingDraft = savedScope?.projectId === null ? readPendingTaskDraft(savedScope) : null;
    if (
      savedView &&
      !savedView.activeTaskId &&
      pendingDraft?.workspacePath &&
      savedView.activeWorkspaceKey === pendingDraft.workspacePath
    ) {
      // 刷新会释放旧 bridge，手机独有的草稿目录随之退出 workspace 候选。
      await openProjectDraft({ projectId: null, hostId: "local" }, "restore");
      return;
    }
    const selectedWorkspace = resolveWebRemoteControlRecoveryTarget(bootstrapResult, options);
    if (!selectedWorkspace) {
      throw toFailure(
        "workspace-closed",
        "No opened desktop workspace is available for Web remote control.",
      );
    }
    if (!selectedWorkspace.canBridge) {
      if (activeRelayProtocol && selectedWorkspace.workspaceKey === currentWorkspaceKey) {
        activeBridgeServiceRegistration?.dispose();
        activeBridgeServiceRegistration = undefined;
        return;
      }
      await renderExternalRelayHomeOnlyRoot(selectedWorkspace.workspaceKey, selectedWorkspace.taskId);
      return;
    }

    const result = await openWorkspaceBridge(selectedWorkspace.workspaceKey, {
      taskId: selectedWorkspace.taskId,
      taskHostId: selectedWorkspace.taskHostId,
    });
    if (options?.preferredWorkspaceKey) {
      // 恢复链路：新桥可读后才切换服务；原任务明确回 chat。
      await confirmRecoveredBridgeReadable(result.services, result.bridge, result.relayProtocol, result.isCurrent);
    }
    renderExternalRelayRoot(result.services, result.bridge, options?.preferredTaskId ? "chat" : undefined);
  };

  const lifecycle = createWebRemoteControlLifecycleRecovery({
    documentTarget: document,
    windowTarget: window,
    onSuspend: () => {
      // hidden/pagehide/freeze 后 JS 与 WebSocket 都可能暂停；先撤销查看，再关闭发送门。
      taskViewPublisher.suspend();
      transport.suspend();
    },
    onRecover: reason => {
      void recoverVisibleSession(reason);
    },
  });
  window.addEventListener("beforeunload", () => {
    isPageUnloading = true;
  });
  window.addEventListener("beforeunload", disposeConnection, { once: true });
  connection.signal.addEventListener("abort", disposeConnection, { once: true });
  transport.start();
}

// ---------- 官方常量（与 main.tsx 一致） ----------

