// 候选页 App：hub 手机令牌门 → 官方远控入口（设备列表 → 配对 → 官方 Root）。
// 旧简化列表/聊天页已下线（git 历史保留）；业务全部走官方组件 + hub 桥。
import { useEffect, useRef, useState } from "react";
import { getToken, api } from "./api";
import { LoginGate } from "./pages/LoginGate";
import { createRemoteSession, type RemoteSessionHandle } from "./remote/remoteSession";

// 首次挂载时校验令牌有效性（不通过则回登录门），通过后把页面交给官方入口状态机。
export function App() {
  const [phase, setPhase] = useState<"checking" | "login" | "remote">(
    getToken() ? "checking" : "login",
  );

  useEffect(() => {
    if (phase !== "checking") return;
    let cancelled = false;
    api
      .status()
      .then(() => {
        if (!cancelled) setPhase("remote");
      })
      .catch(() => {
        if (!cancelled) setPhase("login");
      });
    return () => {
      cancelled = true;
    };
  }, [phase]);

  if (phase === "checking") {
    return <div className="min-h-dvh bg-background" />;
  }
  if (phase === "login") {
    return <LoginGate onReady={() => setPhase("remote")} />;
  }
  return <RemoteHost onLoginRequested={() => setPhase("login")} />;
}

/** 独立 React root 容器：入口/加载/桥接后的官方 Root 都由远控会话命令式渲染。 */
function RemoteHost({ onLoginRequested }: { onLoginRequested: () => void }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<RemoteSessionHandle | null>(null);
  const loginCbRef = useRef(onLoginRequested);
  loginCbRef.current = onLoginRequested;

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const handle = createRemoteSession(container, {
      requestLoginView: () => loginCbRef.current(),
    });
    handleRef.current = handle;
    handle.start();
    return () => {
      handleRef.current = null;
      handle.dispose();
    };
  }, []);

  return <div ref={containerRef} />;
}
