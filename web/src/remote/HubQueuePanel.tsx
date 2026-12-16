// R28-A/R29 Hub 队列入口：保留 Hub 句柄语义（暂存 / 取消 / 失败重发 / 忽略），
// 但不再做桌面队列的编辑、立即发送、排序映射。入口是工具栏里的 ghost 图标按钮，
// 用原生非模态 Popover 承载内容；没有常驻浮钮、几何跟踪和写死颜色。
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { ListTodo } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { api, ApiError, type HubQueueItem } from "../api";
import { getHubTicketRef, subscribeHubTicketRef } from "./ports";

const HubQueueTargetContext = createContext<string | null>(null);

/** 把当前 ws2 连接的目标 ref 传给工具栏入口；切换设备后由 store 通知并清掉旧队列状态。 */
export function HubQueueProvider({ children }: { children: ReactNode }) {
  const target = useSyncExternalStore(subscribeHubTicketRef, getHubTicketRef, getHubTicketRef);
  return <HubQueueTargetContext.Provider value={target}>{children}</HubQueueTargetContext.Provider>;
}

const stateLabel = (item: HubQueueItem) => {
  if (item.state === "working") return item.queue_position ? `队列第 ${item.queue_position} 位` : "等待派发";
  if (item.state === "cancelled") return "已取消";
  if (item.state === "failed") return "发送失败";
  return item.state;
};
const failureText = (item: HubQueueItem) => {
  const code = item.last_error?.reason_code || item.last_error?.code || "";
  const message = item.last_error?.message || "";
  return [code, message].filter(Boolean).join(" · ") || "桌面暂时无法接收这条消息";
};
const errorText = (cause: unknown, fallback: string) =>
  cause instanceof ApiError ? (cause.hint ?? cause.message) : fallback;

/** 与主题菜单/设备头并排的单个入口：首开才读、操作后刷新，关闭后不发任何请求。 */
export function HubQueueButton() {
  const target = useContext(HubQueueTargetContext);
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<HubQueueItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  // 换连接/登出：旧电脑的队列状态和已打开的面板一起丢弃，不会误显示或误操作。
  useEffect(() => {
    setItems([]);
    setError(null);
    setBusy(null);
    setOpen(false);
  }, [target]);

  const refresh = useCallback(async () => {
    if (!target) {
      setError("尚未确定当前电脑，暂时无法读取待发消息");
      setItems([]);
      return;
    }
    try {
      const result = await api.hubQueueList(target);
      setItems(result.items ?? []);
      setError(null);
    } catch (cause) {
      setError(errorText(cause, "待发消息读取失败"));
    }
  }, [target]);

  const operate = async (operationId: string, kind: "cancel" | "resend") => {
    if (!target) {
      setError("尚未确定当前电脑，暂时无法处理待发消息");
      return;
    }
    setBusy(operationId);
    try {
      if (kind === "cancel") await api.hubQueueCancel(operationId, target);
      else await api.hubQueueResend(operationId, target);
    } catch (cause) {
      setError(errorText(cause, kind === "cancel" ? "取消失败，可能已经发出" : "重新发送失败"));
    } finally {
      setBusy(null);
      // 操作后立即重排位置/失败态，不等下一次读取；关闭状态也不会发起请求。
      await refresh();
    }
  };

  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) void refresh();
  };

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="待发消息"
          title="待发消息"
          data-testid="hub-queue-toggle"
          aria-expanded={open}
          className="relative shrink-0"
        >
          <ListTodo className="size-3.5" />
          {items.length > 0 ? (
            <span
              data-testid="hub-queue-count"
              className="absolute -right-1 -top-1 min-w-4 rounded-full bg-primary px-1 text-center text-[10px] leading-4 text-primary-foreground"
            >
              {items.length}
            </span>
          ) : null}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={6}
        className="max-h-[60vh] w-[min(92vw,360px)] overflow-y-auto p-3 text-ui-base"
        data-testid="hub-queue-panel"
      >
        <div className="mb-2 flex items-center justify-between gap-2">
          <strong>待发消息</strong>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => void refresh()}
            disabled={!target}
          >
            刷新
          </Button>
        </div>
        {error ? <div role="alert" className="mb-2 text-destructive">{error}</div> : null}
        {!target ? <div className="text-foreground-subtle">连接确定后才能查看这台电脑的待发消息。</div> : null}
        {target && items.length === 0 && !error ? (
          <div className="text-foreground-subtle">当前没有 Hub 排队项。</div>
        ) : null}
        {items.map(item => (
          <div
            key={item.operation_id}
            data-testid="hub-queue-item"
            data-operation={item.operation_id}
            data-state={item.state}
            className="flex flex-col gap-1 border-t border-border py-2 first:border-t-0"
          >
            <div className="flex items-center justify-between gap-2">
              <span>{stateLabel(item)}</span>
              {item.state === "failed" ? (
                <span className="flex gap-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={busy === item.operation_id}
                    onClick={() => void operate(item.operation_id, "resend")}
                    data-testid="hub-queue-resend"
                  >
                    重新发送
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={busy === item.operation_id}
                    onClick={() => void operate(item.operation_id, "cancel")}
                    data-testid="hub-queue-dismiss"
                  >
                    忽略
                  </Button>
                </span>
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={busy === item.operation_id}
                  onClick={() => void operate(item.operation_id, "cancel")}
                  data-testid="hub-queue-cancel"
                >
                  取消
                </Button>
              )}
            </div>
            <div className="text-foreground-subtle">
              会话 {item.session_id.slice(0, 20)}… · {item.attachments} 个附件
            </div>
            <div className="break-words">{item.text || "（无正文预览）"}</div>
            {item.state === "failed" ? (
              <div data-testid="hub-queue-failure" className="break-words text-destructive">
                原因：{failureText(item)}
              </div>
            ) : null}
          </div>
        ))}
      </PopoverContent>
    </Popover>
  );
}
