// 令牌入口页：静态页面本身不带凭据，用户填入 hub 的手机令牌（localStorage 持久）。
import { useState } from "react";
import { ZCodeAppLogo } from "@zcode/ui/app-logo";
import { Button } from "@zcode/ui/button";
import { api, ApiError, setToken } from "../api";

export function LoginGate({ onReady }: { onReady: () => void }) {
  const [token, setTokenValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (!token.trim() || busy) return;
    setBusy(true);
    setError(null);
    setToken(token);
    try {
      await api.status();
      onReady();
    } catch (err) {
      setError(err instanceof ApiError ? (err.hint ?? err.code) : "连接失败");
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-dvh flex-col items-center justify-center bg-background px-8 text-foreground">
      <ZCodeAppLogo className="mb-6 size-16" />
      <h1 className="mb-2 text-xl font-semibold">ZCode 远程</h1>
      <p className="mb-8 text-center text-sm text-muted-foreground">
        填入手机令牌，连接到你的中转服务
      </p>
      <input
        type="password"
        value={token}
        onChange={event => setTokenValue(event.target.value)}
        onKeyDown={event => event.key === "Enter" && void submit()}
        placeholder="手机令牌"
        autoComplete="off"
        className="mb-4 w-full max-w-xs rounded-xl border border-border bg-card px-4 py-3 text-sm outline-none focus:border-primary"
      />
      {error && <p className="mb-4 text-center text-sm text-red-500">{error}</p>}
      <Button className="w-full max-w-xs rounded-xl" disabled={busy || !token.trim()} onClick={() => void submit()}>
        {busy ? "连接中…" : "连接"}
      </Button>
    </div>
  );
}
