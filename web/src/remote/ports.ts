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

// 当前 ws2 连接绑定的目标 ref：Hub 队列 REST 必须带同一个 ref，否则会读/改到默认电脑。
// 极简外部 store + useSyncExternalStore 上下文，避免为一次目标传递引入整层状态管理。
let currentTicketRef: string | null = null;
const ticketRefListeners = new Set<() => void>();

export function getHubTicketRef(): string | null {
  return currentTicketRef;
}

export function subscribeHubTicketRef(listener: () => void): () => void {
  ticketRefListeners.add(listener);
  return () => { ticketRefListeners.delete(listener); };
}

function setHubTicketRef(ref: string | null): void {
  if (currentTicketRef === ref) return;
  currentTicketRef = ref;
  for (const listener of [...ticketRefListeners]) listener();
}

// ---------- devices/token 端口（hub HTTP -> 官方形状/官方错误语义） ----------

/** hub 设备行 → 官方 relay 记录（每个在线窗口连接一条）。
 *  官方入口按 device_mid 把记录分组成"电脑"，同一台电脑有多个在线窗口时弹连接选择层——
 *  在线 SID 不能合并成一个任意的连接目标（webRemoteControlDeviceGroups.ts 同注）。
 *  hub 的 /v1/devices 按 MID 合并成一行、窗口列在 connections 里；这里按 connections 展开，
 *  没有多个连接的行原样透传（is_default 只留在 hub 选中的那条上）。 */
function toRelayDeviceRecords(rows: Array<Record<string, unknown>>): WebRemoteControlRelayV2Device[] {
  return rows.flatMap(row => {
    const { connections, ...record } = row;
    const sids = Array.isArray(connections)
      ? connections.flatMap(connection => {
          const sid = (connection as { device_sid?: unknown } | null)?.device_sid;
          return typeof sid === "string" && sid ? [sid] : [];
        })
      : [];
    if (sids.length <= 1) return [record as WebRemoteControlRelayV2Device];
    return sids.map(device_sid => ({
      ...record,
      device_sid,
      online: true,
      is_default: Boolean(row.is_default) && device_sid === row.device_sid,
    })) as WebRemoteControlRelayV2Device[];
  });
}

/** 设备列表：hub 登记的全部配对目标（含在线状态）；401 映射 auth-required 让入口走重新登录。 */
export function createHubDevicePort(): (jwt: string, signal: AbortSignal) => Promise<WebRemoteControlRelayV2Device[]> {
  return async (jwt, signal) => {
    try {
      return await withWebRemoteControlHttpSignal(signal, async () => {
        if (jwt !== getToken()) throw new WebRemoteControlV2ConnectionError("auth-required");
        const result = await api.devices();
        return toRelayDeviceRecords(result.devices);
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

/** 当前页面选中的设备：官方入口选完设备后把 sid/mid 留在 URL（?sid=&mid=）。 */
function selectedDeviceFromUrl(): { sid?: string | null; mid?: string | null } {
  try {
    const params = new URL(window.location.href).searchParams;
    const sid = params.get("sid");
    const mid = params.get("mid");
    return sid ? { sid, mid } : {};
  } catch {
    return {};
  }
}

/**
 * ws2 ticket：GET /v1/ws-ticket?sid=&mid= 返回 {token, expires_in}；401 语义同上。
 * ticket 绑定到所选设备的目标（DEV-04）：连接只走该设备的上游，未登记设备由 hub 拒绝。
 */
export function createHubTicketPort(): (jwt: string, signal: AbortSignal) => Promise<string> {
  return async (jwt, signal) => {
    try {
      return await withWebRemoteControlHttpSignal(signal, async () => {
        if (jwt !== getToken()) throw new WebRemoteControlV2ConnectionError("auth-required");
        const result = await api.wsTicket(selectedDeviceFromUrl());
        // ticket 的目标就是这条连接的设备；队列入口按它读写，切设备时旧状态由上下文清空。
        setHubTicketRef(result.ref ?? null);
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
      setHubTicketRef(null);
      notify();
    },
  };
}
