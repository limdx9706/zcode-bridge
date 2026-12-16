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
}
