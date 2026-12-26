// 构建环境是 ZCode monorepo（构建脚本把本目录同步到 packages/bridge-mobile 后执行 vite build）。
// 候选页 = 官方远控入口：#src/* 别名指到官方 packages/web/src（web-remote-control 模块、platform），
// 业务服务经 hub 网关（ws2 rpc-frame）由页面自己的 ChannelClient 提供。
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const HERE = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: [
      // 待发消息入口融入原生工具栏：只把上游真正被远控消费的这两个模块精确指向本地适配，
      // 通用 @ 别名仍负责其余官方组件；适配器内部用相对路径导入原组件，不会回环。
      {
        find: /^@\/WebRemoteControlThemeMenu\.js$/,
        replacement: resolve(HERE, "src/remote/themeMenuAdapter.tsx"),
      },
      {
        find: /^@\/web-remote-control\/WebRemoteControlDeviceHeader\.js$/,
        replacement: resolve(HERE, "src/remote/deviceHeaderAdapter.tsx"),
      },
      // 手机工作台在面板首次挂载时加载设置及终端。组件实现和会话状态由原面板持有。
      {
        find: /^@\/(?:SettingsPage|terminal\/TerminalSession)\.js$/,
        replacement: resolve(HERE, "src/remote/deferredPanels.tsx"),
      },
      // 与 packages/web 相同：@zcode/ui 源码里的 @/ 导入由消费方 vite 解析到 ui/src。
      { find: "@", replacement: resolve(HERE, "../ui/src") },
      // 官方 web 包源码（web-remote-control / platform）用相对路径导入（见 remote/*.ts）。
      // 注意不能加全局 #src 别名：@zcode/shared 包内部的 #src/web-remote-relay/* 会被误指到 web 包。
      {
        find: "d3-path",
        replacement: resolve(HERE, "../../node_modules/d3-path/src/index.js"),
      },
    ],
  },
  optimizeDeps: {
    include: ["react", "react-dom", "react/jsx-runtime"],
  },
  server: {
    port: 5180,
    proxy: {
      // 本机调试：把 API 代理到本地或服务器 hub（ZCODE_BRIDGE_DEV_HUB 可覆盖）。
      "/v1": { target: process.env.ZCODE_BRIDGE_DEV_HUB || "http://127.0.0.1:18790", changeOrigin: true, ws: true },
      "/ws2": { target: process.env.ZCODE_BRIDGE_DEV_HUB || "http://127.0.0.1:18790", changeOrigin: true, ws: true },
      "/healthz": { target: process.env.ZCODE_BRIDGE_DEV_HUB || "http://127.0.0.1:18790", changeOrigin: true },
    },
  },
  build: {
    sourcemap: false,
    chunkSizeWarningLimit: 6000,
  },
});
