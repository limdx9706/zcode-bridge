// R20-F：设备命名入口（本项目包装，不改官方 DeviceListPage / 不做 DOM 注入）。
// - DeviceListPageWithNaming：官方设备页 + 底部安全区固定工具条「管理设备名称」按钮；
//   包装容器给官方 main 追加足够底部 padding，避免工具条盖住列表末项。
// - DeviceNameManager：管理对话框——列全部设备（在线+离线），展示 display_name / MID 短码 /
//   在线状态，逐台重命名（alias；保存带 if_revision 乐观锁；恢复原名=清除 alias）。
// 成功后回调 onRenamed → 宿主刷新官方设备列表（连接选择弹层/切换设备名同源 display_name）；
// 已建立连接与草稿不受影响（只读刷新，不重建桥）。所有文本按纯文本渲染（名字含 HTML 不执行）。
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@zcode/ui/button";
import { api, ApiError, RenameError, type DeviceRow } from "../api";

type Locale = "zh" | "en";

const copyByLocale = {
  zh: {
    manage: "管理设备名称",
    title: "管理设备名称",
    close: "关闭",
    refresh: "刷新",
    loading: "加载设备列表…",
    empty: "当前账号没有可管理的设备",
    loadFailed: "设备列表加载失败",
    online: "在线",
    offline: "离线",
    unknownState: "状态未知",
    rename: "重命名",
    aliasLabel: "设备别名（留空并保存=恢复显示原名）",
    aliasPlaceholder: (original: string) => original || "显示设备原名",
    save: "保存",
    cancel: "取消",
    restore: "恢复原名",
    saving: "保存中…",
    saved: "已保存",
    cleared: "已恢复原名",
    conflict: (current: string | null) =>
      `名称已被其他端修改（当前：${current ?? "（别名已清除）"}）；请基于当前名称重新提交`,
    busy: "另一端正在写入，请稍后重试",
    fullId: "完整标识",
  },
  en: {
    manage: "Manage device names",
    title: "Manage device names",
    close: "Close",
    refresh: "Refresh",
    loading: "Loading devices…",
    empty: "No manageable devices in this account",
    loadFailed: "Failed to load devices",
    online: "Online",
    offline: "Offline",
    unknownState: "Unknown",
    rename: "Rename",
    aliasLabel: "Device alias (save empty to restore the original name)",
    aliasPlaceholder: (original: string) => original || "Shows the original name",
    save: "Save",
    cancel: "Cancel",
    restore: "Restore original",
    saving: "Saving…",
    saved: "Saved",
    cleared: "Alias cleared",
    conflict: (current: string | null) =>
      `Name changed elsewhere (current: ${current ?? "(alias cleared)"}); please resubmit based on it`,
    busy: "Another client is writing; try again shortly",
    fullId: "Full identity",
  },
} as const;

const copy = (locale: Locale) => copyByLocale[locale];

const onlineStateOf = (row: DeviceRow): "online" | "offline" | "unknown" =>
  row.online_state === "online" || row.online_state === "offline" ? row.online_state : "unknown";

const shortMid = (row: DeviceRow) => String(row.device_mid ?? "").slice(0, 8);

/** 行内编辑状态：哪台在编辑、输入值、提交中、行级错误与乐观锁基线。 */
type EditingState = {
  deviceRef: string;
  value: string;
  saving: boolean;
  error: string | null;
  baselineRevision: number | null;
};

export function DeviceNameManager({
  open,
  locale,
  onClose,
  onRenamed,
}: {
  open: boolean;
  locale: Locale;
  onClose(): void;
  /** 任一改名成功后回调（宿主刷新官方设备列表）。 */
  onRenamed(): void;
}) {
  const t = copy(locale);
  const [rows, setRows] = useState<DeviceRow[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [editing, setEditing] = useState<EditingState | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null); // 展开完整标识的 device_ref
  const inputRef = useRef<HTMLInputElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<Element | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const result = await api.devices();
      const list = Array.isArray(result.devices) ? (result.devices as DeviceRow[]) : [];
      list.sort((a, b) => {
        const online = (r: DeviceRow) => (onlineStateOf(r) === "online" ? 0 : 1);
        return online(a) - online(b) || String(a.device_mid ?? "").localeCompare(String(b.device_mid ?? ""));
      });
      setRows(list);
    } catch (error) {
      setRows([]);
      setLoadError(error instanceof ApiError ? error.code : "network-error");
    } finally {
      setLoading(false);
    }
  }, []);

  // 打开时拉取；关闭时清编辑态并归还焦点
  useEffect(() => {
    if (!open) return;
    triggerRef.current = document.activeElement instanceof Element ? document.activeElement : null;
    setEditing(null);
    setExpanded(null);
    setNotice(null);
    void load();
    return () => {
      if (triggerRef.current instanceof HTMLElement) triggerRef.current.focus();
    };
  }, [open, load]);

  // Escape 关闭；Tab 焦点圈限制在对话框内
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key === "Tab" && dialogRef.current) {
        const focusables = dialogRef.current.querySelectorAll<HTMLElement>(
          "button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex='-1'])",
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        } else if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        }
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  const startEdit = (row: DeviceRow) => {
    setEditing({
      deviceRef: String(row.device_ref ?? ""),
      value: typeof row.alias === "string" ? row.alias : "",
      saving: false,
      error: null,
      baselineRevision: typeof row.revision === "number" ? row.revision : null,
    });
  };

  const save = async (row: DeviceRow, clear = false) => {
    if (!editing || editing.saving) return;
    const name = clear ? "" : editing.value;
    setEditing({ ...editing, saving: true, error: null });
    try {
      const result = await api.renameDevice(String(row.device_ref ?? ""), name,
        editing.baselineRevision ?? undefined); // if_revision 乐观锁（列表行的 revision）
      onRenamed();
      void load(); // 刷新本对话框（alias/revision 同源）
      setEditing(null);
      setNotice(result.device.alias === null ? t.cleared : `${t.saved}：${result.device.display_name}`);
    } catch (error) {
      if (error instanceof RenameError) {
        if (error.code === "metadata-conflict") {
          // 冲突：展示当前名字，基于新 revision 让用户重新提交
          setEditing({
            ...editing,
            saving: false,
            error: t.conflict(error.current ? error.current.alias : null),
            baselineRevision: error.current?.revision ?? editing.baselineRevision,
            value: error.current?.alias ?? editing.value,
          });
          return;
        }
        setEditing({ ...editing, saving: false, error: error.code === "metadata-busy" ? t.busy : error.message || error.code });
        return;
      }
      setEditing({ ...editing, saving: false, error: "network-error" });
    }
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 sm:items-center"
      onClick={event => {
        if (event.target === event.currentTarget && !editing?.saving) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={t.title}
        className="max-h-[85dvh] w-full max-w-md overflow-y-auto rounded-t-2xl bg-background p-4 text-foreground shadow-xl sm:rounded-2xl"
        style={{ paddingBottom: "calc(env(safe-area-inset-bottom) + 16px)" }}
      >
        <div className="flex items-center justify-between">
          <h2 className="text-ui-base font-semibold">{t.title}</h2>
          <Button
            type="button"
            variant="ghost"
            aria-label={t.close}
            className="size-9 rounded-lg"
            onClick={() => {
              if (!editing?.saving) onClose();
            }}
          >
            ✕
          </Button>
        </div>

        {notice ? (
          <p role="status" className="mt-2 rounded-lg bg-surface px-3 py-2 text-ui-sm text-foreground-subtle">
            {notice}
          </p>
        ) : null}

        {loading && rows === null ? (
          <p role="status" className="py-10 text-center text-ui-sm text-foreground-subtle">
            {t.loading}
          </p>
        ) : null}

        {loadError ? (
          <div className="mt-3">
            <p role="alert" className="text-ui-sm text-destructive">
              {t.loadFailed}（{loadError}）
            </p>
            <Button type="button" variant="outline" className="mt-2 h-10 px-4" onClick={() => void load()}>
              {t.refresh}
            </Button>
          </div>
        ) : null}

        {Array.isArray(rows) && rows.length === 0 && !loadError ? (
          <div className="mt-3">
            <p className="text-ui-sm text-foreground-subtle">{t.empty}</p>
            <Button type="button" variant="outline" className="mt-2 h-10 px-4" onClick={() => void load()}>
              {t.refresh}
            </Button>
          </div>
        ) : null}

        {Array.isArray(rows) && rows.length > 0 ? (
          <ul className="mt-3 space-y-2">
            {rows.map(row => {
              const deviceRef = String(row.device_ref ?? "");
              const isEditing = editing?.deviceRef === deviceRef;
              const state = onlineStateOf(row);
              return (
                <li key={deviceRef || String(row.device_mid)} className="rounded-xl border border-card-border bg-card px-3 py-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      {/* 展示名一律按纯文本渲染（JSX 文本节点不执行 HTML；重名靠短码辨认） */}
                      <p className="truncate text-ui-base font-medium">{row.display_name ?? shortMid(row)}</p>
                      <p className="mt-0.5 flex items-center gap-1 truncate text-ui-sm text-foreground-subtle">
                        <button
                          type="button"
                          className="h-6 min-w-6 rounded px-1 font-mono underline decoration-dotted underline-offset-2"
                          title={t.fullId}
                          aria-label={`${t.fullId}: ${deviceRef}`}
                          onClick={() => setExpanded(expanded === deviceRef ? null : deviceRef)}
                        >
                          {shortMid(row)}
                        </button>
                        <span aria-hidden="true">·</span>
                        <span className={state === "online" ? "text-success" : state === "offline" ? "text-foreground-subtlest" : "text-foreground-subtle"}>
                          {state === "online" ? t.online : state === "offline" ? t.offline : t.unknownState}
                        </span>
                        {row.alias ? (
                          <span className="rounded bg-surface px-1.5 py-0.5 text-ui-sm text-foreground-subtle">alias</span>
                        ) : null}
                      </p>
                    </div>
                    {!isEditing ? (
                      <Button
                        type="button"
                        variant="outline"
                        className="h-10 shrink-0 rounded-lg px-3"
                        onClick={() => startEdit(row)}
                      >
                        {t.rename}
                      </Button>
                    ) : null}
                  </div>
                  {expanded === deviceRef ? (
                    <p className="mt-1.5 break-all font-mono text-ui-sm text-foreground-subtlest">
                      {deviceRef}
                      {row.device_mid ? <span aria-hidden="true"> · </span> : null}
                      {row.device_mid ?? ""}
                    </p>
                  ) : null}
                  {isEditing && editing ? (
                    <div className="mt-2">
                      <label className="block text-ui-sm font-medium text-foreground-subtle" htmlFor={`alias-${deviceRef}`}>
                        {t.aliasLabel}
                      </label>
                      <input
                        id={`alias-${deviceRef}`}
                        ref={inputRef}
                        type="text"
                        value={editing.value}
                        maxLength={200}
                        autoComplete="off"
                        onChange={event => setEditing({ ...editing, value: event.target.value })}
                        onKeyDown={event => {
                          if (event.key === "Enter") void save(row);
                        }}
                        placeholder={t.aliasPlaceholder(String(row.original_name ?? ""))}
                        className="mt-1 w-full rounded-lg border border-card-border bg-background px-3 py-2 text-ui-base outline-none focus:border-primary"
                      />
                      {editing.error ? (
                        <p role="alert" className="mt-1.5 text-ui-sm text-destructive">
                          {editing.error}
                        </p>
                      ) : null}
                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          className="h-10 rounded-lg px-4"
                          disabled={editing.saving}
                          onClick={() => void save(row)}
                        >
                          {editing.saving ? t.saving : t.save}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          className="h-10 rounded-lg px-3"
                          disabled={editing.saving}
                          onClick={() => setEditing(null)}
                        >
                          {t.cancel}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          className="h-10 rounded-lg px-3"
                          disabled={editing.saving || !row.alias}
                          onClick={() => void save(row, true)}
                        >
                          {t.restore}
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : null}
      </div>
    </div>
  );
}

/** 官方设备页包装：保持官方 DeviceListPage 与连接选择弹层；只在设备页加底部工具条。 */
export function DeviceListPageWithNaming({
  locale,
  children,
  onRenamed,
}: {
  locale: Locale;
  /** 官方 WebRemoteControlDeviceListPage（由宿主按 view 渲染） */
  children: React.ReactNode;
  onRenamed(): void;
}) {
  const t = copy(locale);
  const [open, setOpen] = useState(false);
  return (
    // 给官方 main 追加底部 padding：底部工具条不盖住列表末项
    <div className="[&_main]:pb-28">
      {children}
      <div
        className="fixed inset-x-0 bottom-0 z-40 flex justify-center bg-background/80 backdrop-blur"
        style={{ paddingBottom: "calc(env(safe-area-inset-bottom) + 12px)", paddingTop: 8 }}
      >
        <Button
          type="button"
          variant="outline"
          className="h-11 rounded-xl px-5"
          onClick={() => setOpen(true)}
        >
          {t.manage}
        </Button>
      </div>
      <DeviceNameManager
        open={open}
        locale={locale}
        onClose={() => setOpen(false)}
        onRenamed={onRenamed}
      />
    </div>
  );
}
