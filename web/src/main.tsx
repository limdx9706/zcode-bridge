import "./bridge-styles.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { applyTheme } from "@/useTheme.js";
import { resolveWebRemoteControlInitialTheme } from "../../web/src/web-remote-control/adapters/webRemoteControlThemeSeed.js";
import { App } from "./app";
import { setToken } from "./api";
import { installKeyboardViewportFit } from "./remote/viewportFit";

// 首屏主题偏好解析沿用官方 seed；class 切换、浏览器主题属性和原生 meta 同步
// 全部交给上游 useTheme.applyTheme，不再在本页重复一套解析。
{
  const saved = (() => {
    try {
      return resolveWebRemoteControlInitialTheme({
        storedTheme: localStorage.getItem("zcode-theme"),
        defaultTheme: "zai-dark",
      });
    } catch {
      return "zai-dark" as const;
    }
  })();
  applyTheme(saved);
}

installKeyboardViewportFit();

// 私密链接登录：#token=<手机令牌>。片段不会发到服务器（不进日志/Referer），
// 读出来存 localStorage 后立刻从地址栏抹掉，避免截图/转发泄露。
function captureHashToken(): boolean {
  const match = window.location.hash.match(/^#(?:token|t)=([A-Za-z0-9_=-]{16,})$/);
  if (!match) return false;
  setToken(match[1]);
  history.replaceState(null, "", window.location.pathname + window.location.search);
  return true;
}
captureHashToken();
// 页面已打开时再贴一条新私密链接只触发 hashchange（不刷新页面），捕到就重载让应用重新初始化。
window.addEventListener("hashchange", () => {
  if (captureHashToken()) window.location.reload();
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
