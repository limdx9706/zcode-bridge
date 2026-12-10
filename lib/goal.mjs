// 会话 Goal 与桌面输入队列的关系（官方桌面 4.2.0 源码，提交 6ee88b6）。
//
// 快照 goal.status（packages/shared/src/zcode-protocol-v4/snapshot.ts goalStateSchema）：
//   active / paused / verifying / verified / notSatisfied / failed；会话没有 Goal 时快照不带 goal。
// 桌面自动发出排队项的闸门（…/zcode-protocol-v4/queue-auto-drain.ts shouldAutoDrainV4QueueHead）：
//   会话没有 Goal，或 Goal 已完成才放行。verifier / notSatisfied 期间底层 target 仍是 active，
//   预算耗尽归 paused——快照里只有 verified 算完成。
// Goal 未完成时排队项留在队列，只在人工点「立即」、入队、会话就绪或 Goal 完成时重评；
// 被 Stop 暂停的 Goal 会一直占着闸门。
export const goalStatusOf = snapshot => snapshot?.goal?.status ?? null;
export const goalHoldsQueue = goalStatus => goalStatus != null && goalStatus !== 'verified';
