// R28-A：Hub 队列浮层——展示尚未派发的排队输入及位置/状态，并允许取消。
// 这里只显示 Hub 句柄（deferred），不映射桌面队列的编辑 / 立即发送 / 排序等能力。
// R29-0：派发永久失败的条目保留在浮层（原因 + 重新发送/忽略），消息不再无影无踪。
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, type HubQueueItem } from "../api";

const stateLabel = (item: HubQueueItem) => {
  if (item.state === "working") return item.queue_position ? `队列第 ${item.queue_position} 位` : "等待派发";
  if (item.state === "cancelled") return "已取消";
  if (item.state === "failed") return "发送失败";
  return item.state;
};
const failureText = (item: HubQueueItem) => {
  const code = item.last_error?.reason_code || item.last_error?.code || "";
  const message = item.last_error?.message || "";
  return [code, message].filter(Boolean).join(" · ") || "桌面拒绝了这条输入";
};

export function HubQueuePanel() {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<HubQueueItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  // 浮钮与浮层停在输入框上沿之上：按输入框（<form>）当前几何位置定位，任何视口下都不遮挡
  // 输入框自己的发送键与模型选择；输入框高度、位置或视口变化时跟随。
  const [lift, setLift] = useState(96);
  useEffect(() => {
    let observer: ResizeObserver | null = null;
    let watched: Element | null = null;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const box = document.querySelector<HTMLElement>('[data-testid="v4-composer-input"]')?.closest("form") ?? null;
      if (box && watched !== box) {
        observer?.disconnect();
        watched = box;
        observer = new ResizeObserver(() => schedule());
        observer.observe(box);
      }
      const top = box?.getBoundingClientRect().top;
      setLift(typeof top === "number" && Number.isFinite(top)
        ? Math.max(48, Math.round(window.innerHeight - top) + 8)
        : 96);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
    const finder = new MutationObserver(schedule);
    finder.observe(document.body, { childList: true, subtree: true });
    window.addEventListener("resize", schedule);
    window.visualViewport?.addEventListener("resize", schedule);
    window.visualViewport?.addEventListener("scroll", schedule);
    schedule();
    return () => {
      observer?.disconnect();
      finder.disconnect();
      window.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("scroll", schedule);
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);

  const refresh = useCallback(async () => {
    try {
      const result = await api.hubQueueList();
      if (!alive.current) return;
      setItems(result.items ?? []);
      setError(null);
    } catch (cause) {
      if (!alive.current) return;
      setError(cause instanceof ApiError ? cause.message : "Hub 队列读取失败");
    }
  }, []);

  // R29-6 轮询收敛：只有浮层打开、或关闭时已知仍有排队/失败项，才轮询 /v1/hub-queue；
  // 浮层关闭且队列为空 → 零请求。角标从页面加载到首次打开浮层之间不主动取数（队列为空与否
  // 页面此时无从得知，取数本身就会打破零请求）；打开浮层即刷新，此后由轮询与取消/重新发送
  // 后的即时刷新维持。取消/重新发送的即时刷新让剩余项位置标签立刻重排，不等下一个轮询周期。
  useEffect(() => {
    if (!open && items.length === 0) return;
    void refresh();
    const timer = window.setInterval(() => { void refresh(); }, 2000);
    return () => { window.clearInterval(timer); };
  }, [open, items.length, refresh]);

  const cancel = async (operationId: string) => {
    setBusy(operationId);
    try {
      await api.hubQueueCancel(operationId);
      await refresh();
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : "取消失败：可能已经派发");
      await refresh();
    } finally {
      setBusy(null);
    }
  };

  const resend = async (operationId: string) => {
    setBusy(operationId);
    try {
      await api.hubQueueResend(operationId);
      await refresh();
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : "重新发送失败");
      await refresh();
    } finally {
      setBusy(null);
    }
  };

  const buttonStyle: React.CSSProperties = {
    position: "fixed", right: 12, bottom: lift, zIndex: 1200, border: "1px solid #d0d7de",
    borderRadius: 999, background: "#fff", color: "#1f2328", padding: "8px 14px",
    fontSize: 14, boxShadow: "0 2px 10px rgba(0,0,0,.12)", cursor: "pointer",
  };
  const panelStyle: React.CSSProperties = {
    position: "fixed", right: 12, bottom: lift + 44, zIndex: 1200, width: "min(92vw, 360px)",
    maxHeight: "52vh", overflowY: "auto", background: "#fff", color: "#1f2328",
    border: "1px solid #d0d7de", borderRadius: 12, padding: 12,
    boxShadow: "0 4px 18px rgba(0,0,0,.18)", fontSize: 13,
  };

  return (
    <>
      <button type="button" style={buttonStyle} onClick={() => setOpen(value => !value)}
        data-testid="hub-queue-toggle" aria-expanded={open}>
        Hub 队列 {items.length > 0 ? `(${items.length})` : ""}
      </button>
      {open ? (
        <div style={panelStyle} data-testid="hub-queue-panel">
          <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 8 }}>
            <strong>Hub 队列</strong>
            <button type="button" onClick={() => void refresh()}>刷新</button>
          </div>
          {error ? <div role="alert" style={{ color: "#b42318", marginBottom: 8 }}>{error}</div> : null}
          {items.length === 0 ? <div style={{ color: "#57606a" }}>当前没有 Hub 排队项。</div> : null}
          {items.map(item => (
            <div key={item.operation_id} data-testid="hub-queue-item" data-operation={item.operation_id}
              data-state={item.state}
              style={{ borderTop: "1px solid #d8dee4", padding: "8px 0" }}>
              <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                <span>{stateLabel(item)}</span>
                {item.state === "failed" ? (
                  <span style={{ display: "flex", gap: 6 }}>
                    <button type="button" disabled={busy === item.operation_id}
                      onClick={() => void resend(item.operation_id)}
                      data-testid="hub-queue-resend">重新发送</button>
                    <button type="button" disabled={busy === item.operation_id}
                      onClick={() => void cancel(item.operation_id)}
                      data-testid="hub-queue-dismiss">忽略</button>
                  </span>
                ) : (
                  <button type="button" disabled={busy === item.operation_id}
                    onClick={() => void cancel(item.operation_id)}
                    data-testid="hub-queue-cancel">取消</button>
                )}
              </div>
              <div style={{ color: "#57606a", marginTop: 4 }}>
                会话 {item.session_id.slice(0, 20)}… · {item.attachments} 个附件
              </div>
              <div style={{ marginTop: 4, wordBreak: "break-word" }}>{item.text || "（无正文预览）"}</div>
              {item.state === "failed" ? (
                <div data-testid="hub-queue-failure" style={{ color: "#b42318", marginTop: 4, wordBreak: "break-word" }}>
                  原因：{failureText(item)}
                </div>
              ) : null}
            </div>
          ))}
          <div style={{ color: "#57606a", marginTop: 8, fontSize: 12 }}>
            仅可取消尚未派发的 Hub 排队项；已派发的输入请到会话里处理。发送失败的条目可重新发送（同一输入不会重复执行）或忽略（从列表移除，句柄保持失败事实）。页面空闲时不轮询队列，打开浮层即刷新。
          </div>
        </div>
      ) : null}
    </>
  );
}
