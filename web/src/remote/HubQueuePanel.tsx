// 待发消息入口：保留 Hub 队列语义（暂存 / 取消 / 失败重发 / 忽略），
// 入口是工具栏里的 ghost 图标按钮，用原生非模态 Popover 承载内容。
// 数据按当前连接的 ref 读写：打开或已知有 working 项时 2 秒刷新，关闭且空闲零请求。
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ListTodo } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { api, ApiError, type HubQueueItem } from "../api";

/** 当前连接范围的目标 ref；由 createRemoteSession 在两处 Root 渲染时直接提供。 */
const HubQueueTargetContext = createContext<string | null>(null);
export function HubQueueProvider({ target, children }: { target: string | null; children: ReactNode }) {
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
  // 有 message 就整条展示（即使已含 code），只有裸 code 时才只显示 code。
  return message || code || "桌面暂时无法接收这条消息";
};
const errorText = (cause: unknown, fallback: string) => {
  if (!(cause instanceof ApiError)) return fallback;
  const hint = cause.hint ?? "";
  // ApiError.message 本身就是裸 code；hint 也是 code/缺失时用现有中文 fallback。
  return /\s|[\u4e00-\u9fff]/.test(hint) ? hint : fallback;
};
const shortSession = (id: string) => id.replace(/^sess_/, "").slice(0, 10);

/** 换连接/登出时按 target 重挂，旧实例的状态与在途请求一起作废。 */
export function HubQueueButton() {
  const target = useContext(HubQueueTargetContext);
  return <QueueButton key={target ?? "none"} target={target} />;
}

function QueueButton({ target }: { target: string | null }) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<HubQueueItem[]>([]);
  const [readError, setReadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const requestSeq = useRef(0);

  const refresh = useCallback(async () => {
    if (!target) {
      setItems([]);
      setReadError("尚未确定当前电脑，暂时无法读取待发消息");
      return;
    }
    const seq = ++requestSeq.current;
    try {
      const result = await api.hubQueueList(target);
      if (seq !== requestSeq.current) return;
      setItems(result.items ?? []);
      // 读成功只清读错误；POST 的操作提示要留到重试或关闭才清。
      setReadError(null);
    } catch (cause) {
      if (seq !== requestSeq.current) return;
      setReadError(errorText(cause, "待发消息读取失败"));
    }
  }, [target]);

  const hasWorking = items.some(item => item.state === "working");
  useEffect(() => {
    if (!open && !hasWorking) return;
    let timer: ReturnType<typeof setTimeout>;
    let cancelled = false;
    // 等上次 GET 返回后再约 2s，慢网络不堆积请求、不一路丢弃返回。
    const schedule = () => {
      timer = setTimeout(() => {
        void refresh().finally(() => { if (!cancelled) schedule(); });
      }, 2000);
    };
    schedule();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [open, hasWorking, refresh]);

  const operate = async (operationId: string, kind: "cancel" | "resend") => {
    if (!target) {
      setActionError("尚未确定当前电脑，暂时无法处理待发消息");
      return;
    }
    setBusy(operationId);
    setActionError(null);
    try {
      if (kind === "cancel") await api.hubQueueCancel(operationId, target);
      else await api.hubQueueResend(operationId, target);
    } catch (cause) {
      setActionError(errorText(cause, kind === "cancel" ? "取消失败，可能已经发出" : "重新发送失败"));
    } finally {
      // 操作后立刻刷新位置/失败态；刷新完成才解禁按钮。
      await refresh();
      setBusy(null);
    }
  };

  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) void refresh();
    else {
      setActionError(null);
      setReadError(null);
    }
  };

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="待发消息"
          title={items.length ? `${items.length} 条待发消息` : "待发消息"}
          data-testid="hub-queue-toggle"
          aria-expanded={open}
          className="relative size-8 shrink-0"
        >
          <ListTodo className="size-3.5" />
          {items.length > 0 ? (
            <span
              data-testid="hub-queue-count"
              aria-hidden="true"
              className="absolute -bottom-0.5 -right-0.5 size-2 rounded-full bg-primary ring-1 ring-background"
            />
          ) : null}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={6}
        data-testid="hub-queue-panel"
        className="gap-0 max-w-[92vw] overflow-y-auto overscroll-contain rounded-xl border border-border bg-popover p-3 text-ui-base"
        style={{
          maxHeight: "min(var(--radix-popover-content-available-height, 60vh), calc(var(--zbr-vv-height, 100vh) - 24px))",
          animation: "none",
          opacity: 1,
        }}
      >
        <div className="mb-1 flex items-center justify-between gap-2">
          <strong>待发消息{items.length ? ` · ${items.length}` : ""}</strong>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-h-9 px-3"
            onClick={() => void refresh()}
            disabled={!target}
          >
            刷新
          </Button>
        </div>
        {actionError ? <div role="alert" className="mb-1 text-destructive">{actionError}</div> : null}
        {readError ? <div role="alert" className="mb-1 text-destructive">{readError}</div> : null}
        {!target ? <div className="text-foreground-subtle">连接确定后才能查看这台电脑的待发消息。</div> : null}
        {target && items.length === 0 && !readError ? (
          <div className="py-2 text-foreground-subtle">暂无待发消息</div>
        ) : null}
        {items.map(item => (
          <div
            key={item.operation_id}
            data-testid="hub-queue-item"
            data-state={item.state}
            className="flex flex-col gap-1 border-t border-border py-2 first:border-t-0"
          >
            <div className="text-ui-sm text-foreground-subtle">{stateLabel(item)}</div>
            <div className="break-words">{item.text || "（无正文预览）"}</div>
            <div className="flex items-center justify-between gap-2">
              <span className="min-w-0 break-words text-ui-sm text-foreground-subtle">
                会话 {shortSession(item.session_id)}{item.attachments ? ` · ${item.attachments} 个附件` : ""}
              </span>
              <span className="flex shrink-0 gap-1">
                {item.state === "failed" ? (
                  <>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="min-h-9 px-3"
                      disabled={busy === item.operation_id}
                      onClick={() => void operate(item.operation_id, "resend")}
                      data-testid="hub-queue-resend"
                    >
                      重新发送
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="min-h-9 px-3"
                      disabled={busy === item.operation_id}
                      onClick={() => void operate(item.operation_id, "cancel")}
                      data-testid="hub-queue-dismiss"
                    >
                      忽略
                    </Button>
                  </>
                ) : (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="min-h-9 px-3"
                    disabled={busy === item.operation_id}
                    onClick={() => void operate(item.operation_id, "cancel")}
                    data-testid="hub-queue-cancel"
                  >
                    取消
                  </Button>
                )}
              </span>
            </div>
            {item.state === "failed" ? (
              <div data-testid="hub-queue-failure" className="break-words text-ui-sm text-destructive">
                原因：{failureText(item)}
              </div>
            ) : null}
          </div>
        ))}
      </PopoverContent>
    </Popover>
  );
}
