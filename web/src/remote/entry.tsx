import { StrictMode } from "react";
import { createRoot, type Root as ReactRoot } from "react-dom/client";
import type { WebRemoteControlFailure } from "@zcode/shared";
import { WebRemoteControlEntry } from "../../../web/src/web-remote-control/app/webRemoteControlEntry.js";
import {
  WebRemoteControlDeviceListPage,
  WebRemoteControlFailureScreen,
  WebRemoteControlLoadingScreen,
  resolveWebRemoteControlScreenLocale,
} from "../../../web/src/web-remote-control/views.js";
import { LoginGate } from "../pages/LoginGate";
import { DeviceListPageWithNaming } from "../pages/DeviceNameManager";
import { createHubAuthPort, createHubDevicePort, createHubTicketPort, webRemoteControlStorage } from "./ports";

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
    connect: async connection => {
      viewRoot.render(
        <WebRemoteControlLoadingScreen
          state="connecting"
          locale={resolveWebRemoteControlScreenLocale(navigator.language)}
          device={{ name: connection.params.deviceName }}
        />,
      );
      try {
        const { bootstrapExternalRelayWebRemoteControl } = await import("./remoteSession");
        if (connection.signal.aborted) return;
        await bootstrapExternalRelayWebRemoteControl(connection, viewRoot, remoteEntry, () => {
          options.requestLoginView();
          return true;
        }, getQueueTarget);
      } catch {
        if (!connection.signal.aborted) connection.onFailure({ reason: "unexpected-error" });
      }
    },
    onView: view => {
      if (view.kind === "callback" || view.kind === "login") {
        renderLoginGate(viewRoot, remoteEntry, options);
      } else if (view.kind === "devices") {
        document.title = "ZCode - Web Remote Control";
        if (view.devices.length) void import("./remoteSession").catch(() => {});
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
