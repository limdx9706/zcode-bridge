// 上游手机会话顶栏主题菜单的本地适配：原样渲染官方主题按钮，旁边并排一个待发消息入口。
// 用相对路径导入原组件，避免被精确别名再次指回本文件形成循环。
import type { ComponentProps } from "react";
import { WebRemoteControlThemeMenu as UpstreamThemeMenu } from "../../../ui/src/WebRemoteControlThemeMenu.js";
import { HubQueueButton } from "./HubQueuePanel";

export function WebRemoteControlThemeMenu(props: ComponentProps<typeof UpstreamThemeMenu>) {
  return (
    <>
      <UpstreamThemeMenu {...props} />
      <HubQueueButton />
    </>
  );
}
