import "./bridge-styles.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { resolveWebRemoteControlInitialTheme } from "../../web/src/web-remote-control/index.js";
import { App } from "./app";
import { setToken } from "./api";
import { installKeyboardViewportFit } from "./remote/viewportFit";

// 官方 main.tsx 模块级主题块等价：默认 Zai dark，后续由 Root 的 useTheme 接管。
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
  const resolved =
    saved === "system"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light"
      : saved === "dark" || saved === "zai-dark"
        ? "dark"
        : "light";
  const appliedTheme =
    saved === "system"
      ? resolved === "dark"
        ? "zai-dark"
        : "zai-light"
      : saved === "dark"
        ? "zai-dark"
        : saved === "light"
          ? "zai-light"
          : saved;
  document.documentElement.classList.toggle("dark", resolved === "dark");
  document.documentElement.classList.toggle("theme-zai-light", appliedTheme === "zai-light");
  document.documentElement.classList.toggle("theme-zai-dark", appliedTheme === "zai-dark");
  // 上游 useTheme 的浏览器画布同步：属性已由 index.html 提前写好，这里保持一致，
  // Root 挂载后的主题切换会由 useTheme 继续更新这个属性与原生 meta。
  document.documentElement.setAttribute("data-zcode-browser-theme-surface", resolved);
  document.documentElement.style.colorScheme = resolved;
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
