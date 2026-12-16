// 手机键盘可视区贴合：只根据真实 visualViewport 几何调整整层远控外壳。
// 不猜键盘高度、不写 scrollTo、不碰输入内容、不改系统缩放；没有 visualViewport 时
// 保留上游的 dvh 布局作为唯一兜底。
const FIT_CLASS = "zbr-vv-fit";

let installed = false;

export function installKeyboardViewportFit(): void {
  if (installed || typeof window === "undefined" || typeof document === "undefined") return;
  installed = true;
  let frame = 0;
  let applied = "";

  const clear = () => {
    const root = document.documentElement;
    if (!root.classList.contains(FIT_CLASS)) return;
    root.classList.remove(FIT_CLASS);
    root.style.removeProperty("--zbr-vv-height");
    root.style.removeProperty("--zbr-vv-top");
    applied = "";
  };

  const measure = () => {
    frame = 0;
    // 只贴合远控会话：登录门等非 composer 输入区不能被整屏裁切。
    if (!document.querySelector('[data-testid="v4-composer-input"]')) {
      clear();
      return;
    }
    const vv = window.visualViewport;
    // 缩放中的页面由浏览器自己按 visual viewport 布局；这里再扣一次会双重收缩。
    if (!vv || Math.abs((vv.scale || 1) - 1) > 0.001) {
      clear();
      return;
    }
    const height = Math.round(vv.height);
    const top = Math.round(vv.offsetTop);
    const layoutHeight = Math.round(window.innerHeight);
    // innerHeight 随键盘一起缩小的浏览器已经缩过布局（Android/部分国产内核），
    // 此时 shrink≈0：不启用适配，避免把可见区再扣一次。
    const shrink = layoutHeight - height;
    if (!Number.isFinite(height) || height <= 0 || shrink <= 1) {
      clear();
      return;
    }
    const key = `${height}:${top}`;
    if (key === applied) return;
    applied = key;
    const root = document.documentElement;
    root.style.setProperty("--zbr-vv-height", `${height}px`);
    root.style.setProperty("--zbr-vv-top", `${top}px`);
    root.classList.add(FIT_CLASS);
  };

  const schedule = () => {
    if (!frame) frame = window.requestAnimationFrame(measure);
  };

  window.addEventListener("resize", schedule);
  window.addEventListener("orientationchange", schedule);
  // 焦点进入非 composer 的输入框（登录门）时立刻撤掉贴合。
  document.addEventListener("focusin", event => {
    const node = event.target;
    if (node instanceof HTMLElement && !node.closest('[data-testid="v4-composer-input"]')) {
      schedule();
    }
  });
  window.visualViewport?.addEventListener("resize", schedule);
  window.visualViewport?.addEventListener("scroll", schedule);
  schedule();
  if (new URLSearchParams(window.location.search).get("debug") === "1") installViewportDebugOverlay();
}

// 地址带 ?debug=1 时在可视区左上角显示实测值，用于核对手机内置浏览器的键盘行为。
// 只读、固定定位，不改变滚动范围，键盘避让仍由系统完成。
function installViewportDebugOverlay(): void {
  const panel = document.createElement("pre");
  panel.setAttribute("data-zbr-viewport-debug", "");
  // 固定定位、只读：不进入文档流，不改变滚动范围，避免干扰系统键盘的避让。
  panel.style.cssText = "position:fixed;top:8px;left:8px;z-index:2147483647;max-width:calc(100vw - 16px);margin:0;padding:8px 10px;border-radius:8px;background:rgba(0,0,0,.84);color:#c9f3ff;font:11px/1.4 ui-monospace,Menlo,monospace;white-space:pre-wrap;pointer-events:none;";
  document.body.append(panel);
  const px = (n: number | undefined) => Math.round(n ?? -1);
  const probe = document.createElement("div");
  probe.style.cssText = "position:absolute;top:0;left:0;visibility:hidden;height:100dvh;padding-bottom:env(safe-area-inset-bottom)";
  document.body.append(probe);
  const rect = (selector: string) => {
    const node = document.querySelector(selector);
    if (!node) return "-";
    const box = node.getBoundingClientRect();
    return `${px(box.width)}x${px(box.height)}@${px(box.top)}`;
  };
  const render = () => {
    const vv = window.visualViewport;
    const root = document.documentElement;
    const active = document.activeElement;
    const ios = /iPhone OS ([\d_]+)/.exec(navigator.userAgent)?.[1]?.replace(/_/g, ".") ?? "-";
    const wechat = /MicroMessenger\/([\d.]+)/.exec(navigator.userAgent)?.[1];
    const lines = [
      "ZBR viewport debug",
      `iOS ${ios}${wechat ? ` WeChat ${wechat}` : ""} 100dvh ${px(probe.getBoundingClientRect().height)}`,
      `screen ${screen.width}x${screen.height} inner ${innerWidth}x${innerHeight}`,
      vv ? `visualViewport ${px(vv.width)}x${px(vv.height)} offsetTop ${px(vv.offsetTop)} pageTop ${px(vv.pageTop)} scale ${vv.scale.toFixed(2)}` : "visualViewport none",
      `scrollY ${px(scrollY)} docClient ${root.clientHeight} docScroll ${root.scrollHeight}`,
      `html ${rect("html")} body ${rect("body")} #root ${rect("#root")}`,
      `composer ${rect('[data-testid="v4-composer-input"]')} focus ${active?.tagName ?? "-"}`,
      `fit ${root.classList.contains(FIT_CLASS) ? "on" : "off"} safe-b ${getComputedStyle(probe).paddingBottom}`,
    ];
    panel.textContent = lines.join("\n");
    // 跟随可视区顶部：键盘弹起后系统会把整页上移，固定元素要按 offsetTop 补回才能留在屏幕内。
    panel.style.top = `${Math.round((vv?.offsetTop ?? 0) + 8)}px`;
  };
  render();
  window.setInterval(render, 400);
  for (const event of ["resize", "orientationchange"]) window.addEventListener(event, render, { passive: true });
  window.visualViewport?.addEventListener("resize", render);
  window.visualViewport?.addEventListener("scroll", render);
  document.addEventListener("focusin", render);
  document.addEventListener("focusout", render);
}
