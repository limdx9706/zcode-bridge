// 会话列表页：标题、工作区短名、相对时间；顶部有连接状态点与搜索框。
import { useCallback, useEffect, useRef, useState } from "react";
import { ZCodeAppLogo } from "@zcode/ui/app-logo";
import { LogOutIcon, RefreshCwIcon, SearchIcon } from "lucide-react";
import { api, ApiError, clearToken, type HubStatus, type SessionSummary } from "../api";
import { relativeTime, shortWorkspace } from "../format";

export function SessionListPage({
  onOpen,
  onAuthError,
  onSignOut,
}: {
  onOpen: (sessionId: string, title: string) => void;
  onAuthError: (error: unknown) => void;
  onSignOut: () => void;
}) {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [status, setStatus] = useState<HubStatus | null>(null);
  const [keyword, setKeyword] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<number | null>(null);

  const load = useCallback(
    async (q: string) => {
      try {
        const [list, hub] = await Promise.all([api.sessions(q || undefined), api.status()]);
        setSessions(list.sessions);
        setStatus(hub);
        setError(null);
      } catch (err) {
        onAuthError(err);
        setError(err instanceof ApiError ? (err.hint ?? err.code) : "加载失败");
      } finally {
        setLoading(false);
      }
    },
    [onAuthError],
  );

  useEffect(() => {
    setLoading(true);
    void load(keyword);
  }, [keyword, load]);

  // 每 30 秒静默刷新一次列表（不阻塞交互）。
  useEffect(() => {
    timer.current = window.setInterval(() => void load(keyword), 30_000);
    return () => {
      if (timer.current) window.clearInterval(timer.current);
    };
  }, [load, keyword]);

  const upstream = status?.upstream;

  return (
    <div className="flex min-h-dvh flex-col bg-background text-foreground">
      <header className="sticky top-0 z-10 border-b border-border bg-background/90 backdrop-blur">
        <div className="flex items-center gap-3 px-4 pb-2 pt-[max(0.75rem,env(safe-area-inset-top))]">
          <ZCodeAppLogo className="size-7" />
          <div className="min-w-0 flex-1">
            <div className="text-base font-semibold leading-tight">ZCode</div>
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <span
                className={`inline-block size-1.5 rounded-full ${upstream?.connected ? "bg-green-500" : "bg-amber-500"}`}
              />
              {upstream?.connected ? `桌面 ${upstream.desktopAppVersion ?? ""} 在线` : "桌面离线"}
            </div>
          </div>
          <button
            className="rounded-lg p-2 text-muted-foreground hover:bg-accent"
            onClick={() => void load(keyword)}
            aria-label="刷新"
          >
            <RefreshCwIcon className="size-4" />
          </button>
          <button
            className="rounded-lg p-2 text-muted-foreground hover:bg-accent"
            onClick={() => {
              clearToken();
              onSignOut();
            }}
            aria-label="退出"
          >
            <LogOutIcon className="size-4" />
          </button>
        </div>
        <div className="px-4 pb-3">
          <div className="flex items-center gap-2 rounded-xl border border-border bg-card px-3 py-2">
            <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
            <input
              value={keyword}
              onChange={event => setKeyword(event.target.value)}
              placeholder="搜索会话标题"
              className="w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            />
          </div>
        </div>
      </header>

      <main className="flex-1 overflow-y-auto">
        {error && <p className="px-4 py-6 text-center text-sm text-red-500">{error}</p>}
        {!error && loading && sessions.length === 0 && (
          <p className="px-4 py-10 text-center text-sm text-muted-foreground">加载中…</p>
        )}
        {!error && !loading && sessions.length === 0 && (
          <p className="px-4 py-10 text-center text-sm text-muted-foreground">没有匹配的会话</p>
        )}
        <ul>
          {sessions.map(row => (
            <li key={row.sessionId}>
              <button
                className="flex w-full items-center gap-3 border-b border-border/60 px-4 py-3.5 text-left active:bg-accent"
                onClick={() => onOpen(row.sessionId, row.title)}
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[15px] font-medium">{row.title || "（无标题）"}</div>
                  <div className="mt-0.5 truncate text-xs text-muted-foreground">
                    {shortWorkspace(row.workspacePath)}
                  </div>
                </div>
                <div className="shrink-0 text-xs text-muted-foreground">{relativeTime(row.updatedAt)}</div>
              </button>
            </li>
          ))}
        </ul>
      </main>
    </div>
  );
}
