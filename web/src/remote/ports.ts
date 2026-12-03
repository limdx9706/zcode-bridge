// hub 端口层：把官方 WebRemoteControlEntryOptions 需要的 auth/devices/token 端口
// 接到候选 hub 的 HTTP 接口（/v1/*）。形状对齐官方契约：
//   devices -> WebRemoteControlRelayV2Device[]（@zcode/shared/web-remote-relay）
//   token   -> string（一次性 ws2 ticket，transport 自己拼到 WS URL ?token=）
//   auth    -> 以 hub 手机令牌为登录事实（WebAuthService 的子集）
import { WebRemoteControlV2ConnectionError } from "@zcode/shared/web-remote-relay";
import { withWebRemoteControlHttpSignal } from "../../../web/src/web-remote-control/adapters/webRemoteControlHttpSignal.js";
import type { WebRemoteControlRelayV2Device } from "@zcode/shared/web-remote-relay";
import type { WebAuthService } from "../../../web/src/auth/contract.js";
import type { WebRemoteControlDeviceListAccount } from "../../../web/src/web-remote-control/contract.js";
import { api, ApiError, clearToken, getToken } from "../api";

// ---------- devices/token 端口（hub HTTP -> 官方形状/官方错误语义） ----------

/** 设备列表：hub 只有唯一受管目标；401 映射 auth-required 让入口走重新登录。 */
export function createHubDevicePort(): (jwt: string, signal: AbortSignal) => Promise<WebRemoteControlRelayV2Device[]> {
  return async (jwt, signal) => {
    try {
      return await withWebRemoteControlHttpSignal(signal, async () => {
        if (jwt !== getToken()) throw new WebRemoteControlV2ConnectionError("auth-required");
        const result = await api.devices();
        return result.devices;
      });
    } catch (error) {
      if (error instanceof WebRemoteControlV2ConnectionError) throw error;
      if (error instanceof ApiError && error.status === 401) {
        throw new WebRemoteControlV2ConnectionError("auth-required");
      }
      throw new WebRemoteControlV2ConnectionError("relay-unavailable", true);
    }
  };
}

/** ws2 ticket：GET /v1/ws-ticket 返回 {token, expires_in}；401 语义同上。 */
export function createHubTicketPort(): (jwt: string, signal: AbortSignal) => Promise<string> {
  return async (jwt, signal) => {
    try {
      return await withWebRemoteControlHttpSignal(signal, async () => {
        if (jwt !== getToken()) throw new WebRemoteControlV2ConnectionError("auth-required");
        const result = await api.wsTicket();
        return result.token;
      });
    } catch (error) {
      if (error instanceof WebRemoteControlV2ConnectionError) throw error;
      if (error instanceof ApiError && error.status === 401) {
        throw new WebRemoteControlV2ConnectionError("auth-required");
      }
      throw new WebRemoteControlV2ConnectionError("relay-unavailable", true);
    }
  };
}

// ---------- auth 端口：登录事实 = hub 手机令牌（localStorage，不经 URL/storage 注入） ----------

/** 官方 WebAuthService 子集（webRemoteControlEntry 只用这六个方法）。 */
export interface HubAuthPortOptions {
  /** 入口要求开始登录（未登录/切账号）时回调；宿主渲染 hub 登录门。 */
  requestLoginView(): void;
}

export function createHubAuthPort(options: HubAuthPortOptions): Pick<
  WebAuthService,
  | "getZCodeJwtToken"
  | "getSessionRevision"
  | "subscribeSessionChange"
  | "getActiveAccount"
  | "startLogin"
  | "logout"
> {
  const tokenListeners = new Set<() => void>();
  let seen = currentRevision();
  function currentRevision(): string {
    // revision 代理为令牌本身：令牌被替换/清空即视为新会话，入口自动重启并重新鉴权。
    return getToken();
  }
  const notify = () => {
    const now = currentRevision();
    if (now === seen) return;
    seen = now;
    for (const listener of tokenListeners) listener();
  };
  // 同页签内 clearToken/setToken 后由宿主显式 notify；跨页签用 storage 事件兜底。
  if (typeof window !== "undefined") {
    window.addEventListener("storage", event => {
      if (event.key === "zcode-bridge-token") notify();
    });
  }
  return {
    getZCodeJwtToken: () => getToken() || null,
    getSessionRevision: () => currentRevision(),
    subscribeSessionChange: listener => {
      tokenListeners.add(listener);
      return () => tokenListeners.delete(listener);
    },
    getActiveAccount: () =>
      getToken()
        ? ({ displayName: "ZCode Hub", provider: "bigmodel" } satisfies WebRemoteControlDeviceListAccount)
        : null,
    startLogin: async () => {
      options.requestLoginView();
    },
    logout: async () => {
      clearToken();
      notify();
    },
  };
}
