// 构建环境是 ZCode monorepo（构建脚本把本目录同步到 packages/bridge-mobile 后执行 vite build）。
// 数据全部走 hub 的同源 HTTP 业务接口（/v1/*），不碰官方 relay 协议。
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
      // 与 packages/web 相同：@zcode/ui 源码里的 @/ 导入由消费方 vite 解析到 ui/src。
      { find: "@", replacement: resolve(HERE, "../ui/src") },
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
      "/v1": { target: process.env.ZCODE_BRIDGE_DEV_HUB || "http://127.0.0.1:18790", changeOrigin: true },
      "/healthz": { target: process.env.ZCODE_BRIDGE_DEV_HUB || "http://127.0.0.1:18790", changeOrigin: true },
    },
  },
  build: {
    sourcemap: false,
    chunkSizeWarningLimit: 6000,
  },
});
