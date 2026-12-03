// 输入区：圆角输入框 + 发送按钮；会话运行中时提供 排队/插话 模式切换。
import { useRef, useState } from "react";
import { ArrowUpIcon } from "lucide-react";

export type SendMode = "send" | "queue" | "guide";

const MODES: Array<{ value: SendMode; label: string }> = [
  { value: "send", label: "发送" },
  { value: "queue", label: "排队" },
  { value: "guide", label: "插话" },
];

export function Composer({
  onSend,
  running,
}: {
  onSend: (text: string, mode: SendMode) => Promise<void>;
  running: boolean;
}) {
  const [text, setText] = useState("");
  const [mode, setMode] = useState<SendMode>("send");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const areaRef = useRef<HTMLTextAreaElement>(null);

  const submit = async () => {
    const value = text.trim();
    if (!value || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onSend(value, running && mode === "send" ? "queue" : mode);
      setText("");
      if (areaRef.current) areaRef.current.style.height = "auto";
    } catch (err) {
      setError(err instanceof Error ? err.message : "发送失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <footer className="border-t border-border bg-background px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-2">
      {running && (
        <div className="mx-auto mb-2 flex max-w-3xl items-center gap-1.5 px-1">
          {MODES.map(item => (
            <button
              key={item.value}
              onClick={() => setMode(item.value)}
              className={`rounded-full px-3 py-1 text-xs ${
                mode === item.value ? "bg-primary text-primary-foreground" : "bg-card text-muted-foreground"
              }`}
            >
              {item.label}
            </button>
          ))}
          <span className="ml-1 text-xs text-muted-foreground">会话运行中</span>
        </div>
      )}
      {error && <p className="mx-auto max-w-3xl px-1 pb-1 text-xs text-red-500">{error}</p>}
      <div className="mx-auto flex max-w-3xl items-end gap-2">
        <textarea
          ref={areaRef}
          value={text}
          onChange={event => {
            setText(event.target.value);
            const el = event.target;
            el.style.height = "auto";
            el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
          }}
          placeholder="给 ZCode 发消息…"
          rows={1}
          className="max-h-40 flex-1 resize-none rounded-2xl border border-border bg-card px-4 py-3 text-[15px] outline-none focus:border-primary"
        />
        <button
          onClick={() => void submit()}
          disabled={busy || !text.trim()}
          className="flex size-11 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground disabled:opacity-40"
          aria-label="发送"
        >
          <ArrowUpIcon className="size-5" />
        </button>
      </div>
    </footer>
  );
}
