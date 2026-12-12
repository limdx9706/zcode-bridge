# Bridge Spec v1

主 Agent 查阅代码和历史，把可独立交付的场景写成任务。用 `zcode_task_inspect` 的 devices、sessions、list 三个视图确定设备、会话、上次进度。派发入口为 `zcode_task_submit`。下例中的路径、基线和会话 ID 须取自目标设备。

```json
{
  "task_id": "refund-01",
  "session_id": "sess_12345678",
  "depends_on": [],
  "goal": false,
  "contract": {
    "goal": "重复退款只记一次账",
    "facts": ["refund.mjs 中入账发生在去重之前，重复回调可复现"],
    "baseline": {"workspace": "/work", "repository": "/work/pay", "head": "12deabc", "branch": "main", "dirty": false},
    "scope": "退款服务及对应测试",
    "requirements": ["同一交易并发回调只记账一次"],
    "risk": "high",
    "edge_cases": "并发重试、事务回滚、请求超时",
    "compatibility": "保持现有响应码和账单接口",
    "blockers": "交易标识缺失时报告业务决策点",
    "tests": ["node --test test/refund.test.mjs"],
    "checks": [{"id": "A01", "title": "同时发两次相同回调后仅有一条流水"}]
  }
}
```

workspace 与会话返回的路径完全一致。repository 在 Git 根目录与会话根目录不同时填写。dirty 可用文字列出已存在的修改。tests 每项是一条可执行的前台 Bash 命令。高风险任务必填 edge_cases、compatibility 和 blockers。每个验收项给出可观察的触发条件和预期结果。

顶层 goal=true 选择原生目标，contract.goal 是任务业务目标。原生目标连同验证命令需在 4000 字符内。已有目标会阻止设置。auto_approve 默认开启，按需传 false。重复请求返回同一任务。修复或补证据时携带当前 version，保留 session_id、task_id、依赖、测试和验收编号，更新事实与基线。按[验收协议](REVIEW-PROTOCOL.md)复核。

## 等待与维护

默认 `wait=true`，`timeout_ms` 为本次等待总预算，范围从 250 毫秒到 ZCODE_WAIT_MAX_MS（默认 10800000）。等待结束后同一回执包含执行摘要、差异预览、测试日志摘录和 review_id。缺项通过 inspect 的 evidence、execution、history 视图调查。测试命令生成的 Git 差异预览最多 4096 字节，需结合原始提交审查。

等待模式默认 `auto_compact=true`，可单次关闭。确认任务归属并保存本轮记录后发起原生压缩，测试失败或缺少测试也触发，accepted 表示已受理。压缩期间下一任务先登记为 queued，以 task_id 续等，实际投递后关联 operation_id。后台派单用 `wait=false`，需要压缩时显式传 `auto_compact=true`。Hub 常驻跟踪，纯 Direct 在本机 Bridge 进程存活期间跟踪，进程重启后以原设备和任务编号恢复。
