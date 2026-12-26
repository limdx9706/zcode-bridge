import { lazy, Suspense, type ComponentProps } from "react";
import { useZCodeIntl } from "../../../ui/src/i18n/IntlContext.js";

const Settings = lazy(() =>
  import("../../../ui/src/SettingsPage.js").then(({ SettingsPage }) => ({ default: SettingsPage })),
);
const Terminal = lazy(() =>
  import("../../../ui/src/terminal/TerminalSession.js").then(({ TerminalSession }) => ({ default: TerminalSession })),
);

function PanelLoading() {
  const { intl } = useZCodeIntl();
  return (
    <div role="status" className="flex h-full items-center justify-center bg-background text-ui-base text-foreground-subtle">
      {intl.formatMessage({ id: "common.loading" })}
    </div>
  );
}

export function SettingsPage(props: ComponentProps<typeof Settings>) {
  return (
    <Suspense fallback={<PanelLoading />}>
      <Settings {...props} />
    </Suspense>
  );
}

export function TerminalSession(props: ComponentProps<typeof Terminal>) {
  return (
    <Suspense fallback={<PanelLoading />}>
      <Terminal {...props} />
    </Suspense>
  );
}
