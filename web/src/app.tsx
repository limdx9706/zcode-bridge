// 聚焦的手机页面：列表 + 会话两个视图，状态机是我们自己的（不迁就官方远控那套）。
import { useCallback, useEffect, useState } from "react";
import { useTheme } from "@zcode/ui/useTheme";
import { ZCodeIntlProvider } from "@/i18n/index";
import { ApiError, getToken } from "./api";
import { LoginGate } from "./pages/LoginGate";
import { SessionListPage } from "./pages/SessionListPage";
import { SessionPage } from "./pages/SessionPage";

type Route = { name: "list" } | { name: "session"; sessionId: string; title: string };

function Shell() {
  useTheme(); // 负责把主题落到 <html> 的 class 与 meta
  const [authed, setAuthed] = useState(() => Boolean(getToken()));
  const [route, setRoute] = useState<Route>({ name: "list" });

  const onAuthError = useCallback((error: unknown) => {
    if (error instanceof ApiError && error.status === 401) setAuthed(false);
  }, []);

  useEffect(() => {
    document.title = route.name === "session" ? route.title || "ZCode" : "ZCode";
  }, [route]);

  if (!authed) return <LoginGate onReady={() => setAuthed(true)} />;

  return route.name === "list" ? (
    <SessionListPage
      onOpen={(sessionId, title) => setRoute({ name: "session", sessionId, title })}
      onAuthError={onAuthError}
      onSignOut={() => setAuthed(false)}
    />
  ) : (
    <SessionPage
      sessionId={route.sessionId}
      initialTitle={route.title}
      onBack={() => setRoute({ name: "list" })}
      onAuthError={onAuthError}
    />
  );
}

export function App() {
  // Reasoning 等官方组件依赖 intl 上下文；不带服务的 Provider 回退到浏览器语言。
  return (
    <ZCodeIntlProvider>
      <Shell />
    </ZCodeIntlProvider>
  );
}
