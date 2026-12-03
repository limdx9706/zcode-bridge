// 会话页：时间线（轮询）+ 输入框。发送后进入密集轮询直到助手回复稳定。
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeftIcon } from "lucide-react";
import { api, ApiError, type FullMessage } from "../api";
import { Timeline } from "../components/Timeline";
import { Composer, type SendMode } from "../components/Composer";

const IDLE_POLL_MS = 4_000;
const ACTIVE_POLL_MS = 2_000;

function lastAssistantStable(messages: FullMessage[]): boolean {
  const last = messages.at(-1);
  if (!last || last.info?.role !== "assistant") return false;
  const text = (last.parts ?? [])
    .filter(part => part?.type === "text")
    .map(part => String(part.text ?? ""))
    .join("");
  return Boolean(text.trim()) && Boolean(last.info?.time?.completed);
}

export function SessionPage({
  sessionId,
  initialTitle,
  onBack,
  onAuthError,
}: {
  sessionId: string;
  initialTitle: string;
  onBack: () => void;
  onAuthError: (error: unknown) => void;
}) {
  const [messages, setMessages] = useState<FullMessage[]>([]);
  const [title, setTitle] = useState(initialTitle);
  const [sessionStatus, setSessionStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [awaitingReply, setAwaitingReply] = useState(false);
  const stableRounds = useRef(0);
  const bottomRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      const result = await api.history(sessionId, 80);
      setMessages(result.messages);
      setTitle(result.session.title ?? initialTitle);
      setSessionStatus(result.session.status);
      setError(null);
      if (awaitingReply && lastAssistantStable(result.messages)) {
        stableRounds.current += 1;
        if (stableRounds.current >= 2) setAwaitingReply(false); // 连续两轮稳定视为回复完成
      } else {
        stableRounds.current = 0;
      }
    } catch (err) {
      onAuthError(err);
      setError(err instanceof ApiError ? (err.hint ?? err.code) : "加载失败");
    }
  }, [sessionId, initialTitle, awaitingReply, onAuthError]);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => {
      if (!document.hidden) void load();
    }, awaitingReply ? ACTIVE_POLL_MS : IDLE_POLL_MS);
    return () => window.clearInterval(timer);
  }, [load, awaitingReply]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "end" });
  }, [messages.length]);

  const send = async (text: string, mode: SendMode) => {
    await api.send(sessionId, text, mode);
    setAwaitingReply(true);
    stableRounds.current = 0;
    await load();
  };

  return (
    <div className="flex h-dvh flex-col bg-background text-foreground">
      <header className="sticky top-0 z-10 border-b border-border bg-background/90 backdrop-blur">
        <div className="flex items-center gap-2 px-2 py-2.5 pt-[max(0.625rem,env(safe-area-inset-top))]">
          <button className="rounded-lg p-2 text-muted-foreground hover:bg-accent" onClick={onBack} aria-label="返回">
            <ArrowLeftIcon className="size-5" />
          </button>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[15px] font-semibold leading-tight">{title || "（无标题）"}</div>
            <div className="text-xs text-muted-foreground">
              {sessionStatus === "running" ? "运行中" : (sessionStatus ?? "")}
              {awaitingReply ? " · 等待回复…" : ""}
            </div>
          </div>
        </div>
      </header>

      <main className="flex-1 overflow-y-auto px-4 py-4">
        {error && <p className="py-4 text-center text-sm text-red-500">{error}</p>}
        <Timeline messages={messages} />
        <div ref={bottomRef} />
      </main>

      <Composer onSend={send} running={sessionStatus === "running"} />
    </div>
  );
}
