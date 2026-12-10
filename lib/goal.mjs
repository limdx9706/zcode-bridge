// 会话 Goal 与桌面输入队列的关系（官方桌面 4.2.0 源码，提交 6ee88b6）。
//
// 桌面自动发出排队项的闸门（…/zcode-protocol-v4/queue-auto-drain.ts shouldAutoDrainV4QueueHead）
// 读的是桌面自己的记录 session_target.status：没有 Goal 或 Goal 已完成（complete）才放行；
// active / paused / budget_limited 一律留在队列，且这次不放行不安排重试——被 Stop 暂停的 Goal
// 会一直占着闸门。回合结束、入队、会话就绪、Goal 完成或被清除时都会重评；闸门开着时排队项数秒内发出。
//
// 远控快照里的 goal.status 不代表这份记录：快照由事件流投影而成，冷恢复重放完成验证事件时不核对
// targetId，早先目标的「验证通过」会把当前 Goal 显示成 verified。实测 sess_c93f6c07…：快照 verified，
// 本机记录 paused（2026-12-10）。所以「队列是否被 Goal 记录挡住」按队列行为判定
//（lib/execution-wait.mjs judgeDeferred）；下面的函数只把快照的说法带回回执，供人参考。
export const goalStatusOf = snapshot => snapshot?.goal?.status ?? null;
/** 快照声称该会话的 Goal 未完成（active / paused / verifying / notSatisfied / failed；预算耗尽归 paused）。 */
export const goalUnfinishedInSnapshot = goalStatus => goalStatus != null && goalStatus !== 'verified';
