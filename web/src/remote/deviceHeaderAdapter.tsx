// 上游侧栏/宽屏设备名行的本地适配：设备切换与标题完全复用官方组件，只在设备名旁并列
// 待发消息入口；相对路径导入原组件，避免精确别名回环。
import type { ComponentProps } from "react";
import { WebRemoteControlDeviceHeader as UpstreamDeviceHeader } from "../../../ui/src/web-remote-control/WebRemoteControlDeviceHeader.js";
import { HubQueueButton } from "./HubQueuePanel";

export function WebRemoteControlDeviceHeader(props: ComponentProps<typeof UpstreamDeviceHeader>) {
  return (
    <div className="flex w-full min-w-0 items-center gap-1">
      <div className="min-w-0 flex-1">
        <UpstreamDeviceHeader {...props} />
      </div>
      <HubQueueButton />
    </div>
  );
}
