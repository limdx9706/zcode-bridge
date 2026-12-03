// 消息时间线：复用官方 ai-elements 的 Message/MessageContent/MessageResponse（原生气泡与
// markdown 渲染）与 Reasoning 折叠块；工具调用渲染成简洁的状态行（聚焦页面，不还原桌面全量工具块）。
import { memo, type ReactNode } from "react";
import { Message, MessageContent, MessageResponse } from "@zcode/ui/message";
import { useTheme, resolveTheme } from "@zcode/ui/useTheme";
import {
  Reasoning,
  ReasoningContent,
  ReasoningTrigger,
} from "@/components/ai-elements/reasoning";
import {
  CheckCircle2Icon,
  CircleDashedIcon,
  Loader2Icon,
  WrenchIcon,
  XCircleIcon,
} from "lucide-react";
import type { FullMessage } from "../api";

type Part = Record<string, unknown>;

function ToolRow({ part }: { part: Part }) {
  const status = String((part.state as { status?: string } | undefined)?.status ?? "");
  const tool = String(part.tool ?? "tool");
  const icon =
    status === "completed" ? (
      <CheckCircle2Icon className="size-3.5 text-green-500" />
    ) : status === "error" ? (
      <XCircleIcon className="size-3.5 text-red-500" />
    ) : status === "running" || status === "pending" ? (
      <Loader2Icon className="size-3.5 animate-spin text-amber-500" />
    ) : (
      <CircleDashedIcon className="size-3.5 text-muted-foreground" />
    );
  const title = String(
    ((part.state as { input?: { description?: string; command?: string } } | undefined)?.input?.description ??
      (part.state as { input?: { command?: string } } | undefined)?.input?.command ??
      "") as string,
  );
  return (
    <div className="flex items-center gap-2 rounded-lg border border-border/70 bg-card/60 px-3 py-2 text-xs text-muted-foreground">
      {icon}
      <WrenchIcon className="size-3.5 shrink-0" />
      <span className="font-mono font-medium text-foreground/80">{tool}</span>
      {title && <span className="truncate">{title}</span>}
    </div>
  );
}

function AssistantParts({ parts, theme }: { parts: Part[]; theme: "light" | "dark" }) {
  const nodes: ReactNode[] = [];
  parts.forEach((part, index) => {
    if (!part || typeof part !== "object") return;
    if (part.type === "text" && String(part.text ?? "").trim()) {
      nodes.push(
        <MessageResponse key={index} theme={theme}>
          {String(part.text)}
        </MessageResponse>,
      );
    } else if (part.type === "reasoning" && String(part.text ?? "").trim()) {
      nodes.push(
        <Reasoning key={index} className="w-full" defaultOpen={false}>
          <ReasoningTrigger />
          <ReasoningContent>{String(part.text)}</ReasoningContent>
        </Reasoning>,
      );
    } else if (part.type === "tool") {
      nodes.push(<ToolRow key={index} part={part} />);
    }
  });
  return <>{nodes}</>;
}

export const Timeline = memo(function Timeline({ messages }: { messages: FullMessage[] }) {
  const { theme } = useTheme();
  const resolved = resolveTheme(theme);
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-5 pb-2">
      {messages.map((message, index) => {
        const role = message.info?.role === "user" ? "user" : "assistant";
        const parts = Array.isArray(message.parts) ? message.parts : [];
        const key = message.info?.messageId ?? message.info?.id ?? index;
        return (
          <Message key={key} from={role}>
            <MessageContent>
              {role === "user" ? (
                <span className="whitespace-pre-wrap break-words text-ui-base">
                  {parts
                    .filter(part => part?.type === "text")
                    .map(part => String(part.text ?? ""))
                    .join("\n")}
                </span>
              ) : (
                <AssistantParts parts={parts} theme={resolved} />
              )}
            </MessageContent>
          </Message>
        );
      })}
    </div>
  );
});
