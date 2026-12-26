// hub 的 HTTP 业务接口客户端。token 由用户在页面里填入（存 localStorage），
// 页面本身静态分发、不含任何凭据；API 一律同源。
const TOKEN_KEY = "zcode-bridge-token";

export const getToken = (): string => localStorage.getItem(TOKEN_KEY) ?? "";
export const setToken = (token: string) => localStorage.setItem(TOKEN_KEY, token.trim());
export const clearToken = () => localStorage.removeItem(TOKEN_KEY);

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly hint?: string;
  constructor(status: number, code: string, hint?: string) {
    super(code);
    this.status = status;
    this.code = code;
    this.hint = hint;
  }
}

/** 队列读写必须带当前连接的设备 ref；缺失时明确提示，不回落到 hub 默认电脑。 */
const queueTargetMissing = () =>
  new ApiError(0, "queue-target-missing", "尚未确定当前电脑，暂时无法读取待发消息");

async function call<T>(path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method: body === undefined ? "GET" : "POST",
      cache: "no-store",
      headers: {
        authorization: `Bearer ${getToken()}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new ApiError(0, "network-error", "网络不通，检查手机网络或 hub 服务");
  }
  const data = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; hint?: string } & Record<string, unknown>)
    | null;
  if (response.status === 401) {
    clearToken();
    throw new ApiError(401, "unauthorized", "令牌无效或已吊销，请重新填入");
  }
  if (!response.ok || data?.ok === false) {
    throw new ApiError(response.status, String(data?.error ?? `http-${response.status}`), data?.hint);
  }
  return data as T;
}

export type SessionSummary = {
  sessionId: string;
  title: string;
  workspacePath: string;
  archived: boolean;
  updatedAt: number | null;
};

export type HubStatus = {
  ok: true;
  hub: { version: string };
  credentials: { present: boolean; linkSaved: boolean };
  upstream: { connected: boolean; desktopAppVersion: string | null; error: string | null };
};

// 与 hub 的 full 历史一致：{ info: {messageId, role, time}, parts: [...] }
export type FullMessage = {
  info?: { messageId?: string; id?: string; role?: string; time?: { created?: number; completed?: number } };
  parts?: Array<Record<string, unknown>>;
};

export type HistoryResult = {
  ok: true;
  session: { sessionId: string; workspace: string; title: string | null; status: string | null };
  totalMessages: number;
  messages: FullMessage[];
};

// ws2 ticket（候选页官方 transport 建连用；token 在 Upgrade 时被 hub 原子消费）
export type WsTicketResult = {
  ok: true;
  token: string;
  expires_in: number;
  upstreamConnected: boolean;
  /** ticket 绑定的目标 ref（DEV-04）：连接只走这台设备的上游 */
  ref?: string | null;
};
// 设备列表（候选页官方设备入口用；hub 登记的全部配对目标，含在线状态与设备名）
export type DevicesResult = {
  ok: true;
  devices: Array<DeviceRow & {
    device_mid: string;
    online: boolean;
    created_at: number;
    meta: { name: string; version?: string };
    is_default: boolean;
    connections: Array<{ device_sid: string }>;
  }>;
  connected: boolean;
};

// R20：设备行的新字段（管理设备名称对话框用）
export type DeviceRow = {
  device_ref?: string;
  device_mid?: string;
  device_sid?: string | null;
  display_name?: string;
  alias?: string | null;
  original_name?: string | null;
  online_state?: "online" | "offline" | "unknown";
  discovery_status?: "ok" | "failed";
  revision?: number;
};

export type RenameDeviceResult = {
  ok: true;
  scope: "hub" | "local";
  device: { device_ref: string; device_mid: string; alias: string | null; original_name: string | null; display_name: string; revision: number };
};

export class RenameError extends Error {
  readonly status: number;
  readonly code: string;
  readonly current?: { alias: string | null; revision: number };
  constructor(status: number, code: string, message: string, current?: { alias: string | null; revision: number }) {
    super(message);
    this.status = status;
    this.code = code;
    this.current = current;
  }
}

export const api = {
  status: () => call<HubStatus>("/v1/status"),
  // 带所选设备（DEV-04）：hub 把 ticket 绑定到该目标；未登记的设备 404，不落到默认目标
  wsTicket: (device?: { sid?: string | null; mid?: string | null }) => {
    const query = device?.sid
      ? `?sid=${encodeURIComponent(device.sid)}${device.mid ? `&mid=${encodeURIComponent(device.mid)}` : ""}`
      : "";
    return call<WsTicketResult>(`/v1/ws-ticket${query}`);
  },
  devices: () => call<DevicesResult>("/v1/devices"),
  // R20-B：设备命名（POST /v1/devices/rename）；if_revision 乐观锁，冲突带当前值
  renameDevice: async (device: string, name: string, ifRevision?: number): Promise<RenameDeviceResult> => {
    let response: Response;
    try {
      response = await fetch("/v1/devices/rename", {
        method: "POST",
        cache: "no-store",
        headers: { authorization: `Bearer ${getToken()}`, "content-type": "application/json" },
        body: JSON.stringify({ device, name, ...(ifRevision !== undefined ? { if_revision: ifRevision } : {}) }),
      });
    } catch {
      throw new RenameError(0, "network-error", "网络不通，检查手机网络或 hub 服务");
    }
    const data = (await response.json().catch(() => null)) as
      | ({ ok?: boolean; error?: string; hint?: string; message?: string; current?: { alias: string | null; revision: number } } & Record<string, unknown>)
      | null;
    if (response.status === 401) {
      clearToken();
      throw new RenameError(401, "unauthorized", "令牌无效或已吊销，请重新填入");
    }
    if (!response.ok || data?.ok === false) {
      throw new RenameError(response.status, String(data?.error ?? `http-${response.status}`),
        String(data?.message ?? data?.hint ?? data?.error ?? `http-${response.status}`), data?.current);
    }
    return data as RenameDeviceResult;
  },
  sessions: (q?: string) =>
    call<{ ok: true; total: number; sessions: SessionSummary[] }>(
      `/v1/sessions?limit=100${q ? `&q=${encodeURIComponent(q)}` : ""}`,
    ),
  history: (sessionId: string, limit = 80) =>
    call<HistoryResult>(`/v1/sessions/${sessionId}/history`, { limit, full: true }),
  send: (sessionId: string, text: string, mode: "send" | "queue" | "guide") =>
    call<{ ok: true; ack?: unknown }>(`/v1/sessions/${sessionId}/send`, { text, mode }),

  // R28-A：Hub 队列（不是桌面队列；只有尚未派发的条目可取消）
  // R29-0：failed 条目保留在列表里（原因 + 重新发送），不再无影无踪
  // 每次都带当前 ws2 连接的 ref：不带目标会命中 hub 默认电脑，这里明确拒绝而不是静默误操作。
  hubQueueList: (target?: string | null) => target
    ? call<HubQueueResult>(`/v1/hub-queue?target=${encodeURIComponent(target)}`)
    : Promise.reject(queueTargetMissing()),
  hubQueueCancel: (operationId: string, target?: string | null) => target
    ? call<{ ok: true; cancelled: true; operation_id: string }>("/v1/hub-queue/cancel", {
        operation_id: operationId, target,
      })
    : Promise.reject(queueTargetMissing()),
  hubQueueResend: (operationId: string, target?: string | null) => target
    ? call<{ ok: true; operation_id: string; state: string }>("/v1/hub-queue/resend", {
        operation_id: operationId, target,
      })
    : Promise.reject(queueTargetMissing()),
};

export type HubQueueItem = {
  operation_id: string;
  session_id: string;
  input_id: string;
  state: string;
  queue_position: number | null;
  created_at: number | null;
  source: string;
  text: string;
  attachments: number;
  requested_delivery?: string;
  context_refs?: number;
  failed_at?: number | null;
  last_error?: { code: string | null; reason_code: string | null; message: string | null } | null;
};

export type HubQueueResult = { ok: true; items: HubQueueItem[] };
