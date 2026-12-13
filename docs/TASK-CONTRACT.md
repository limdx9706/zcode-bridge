# 任务书

主 Agent 先调研代码和历史，把可以独立交付的场景写成任务书。用 `zcode_task_inspect` 的 devices、sessions、list 三个视图确定设备、会话和上次进度，派发入口为 `zcode_task_submit`。下例中的路径、起点提交和会话 ID 取自目标设备。

```json
{
  "task_id": "refund-01",
  "session_id": "sess_12345678",
  "depends_on": [],
  "contract": {
    "goal": "重复退款只记一次账",
    "intent": "回调重试和用户重复点击都不会多记流水",
    "non_goals": ["退款报表的展示名"],
    "facts": ["refund.mjs:12 入账发生在去重之前，重复回调可复现"],
    "baseline": {"workspace": "/work", "repository": "/work/pay", "head": "12deabc", "branch": "main", "dirty": false},
    "scope": "退款服务及对应测试",
    "approach": "入账前按交易号加行锁，沿用订单服务现有的加锁写法",
    "requirements": ["同一交易的并发回调只记账一次，其余回调返回已有流水号"],
    "risk": "high",
    "edge_cases": "并发重试、事务回滚、请求超时",
    "compatibility": "保持现有响应码和账单接口",
    "blockers": "交易标识缺失时停下并说明",
    "plan": [
      {
        "title": "入账前去重",
        "files": ["修改 pay/refund.mjs", "测试 pay/test/refund.test.mjs"],
        "interfaces": "boolean post(Refund)，true 表示本次新入账",
        "steps": [
          "先写 test_concurrent_callbacks_post_once：并发两次 post，只有一次返回 true",
          "实现 post 的加锁去重",
          "运行测试，通过后提交"
        ]
      }
    ],
    "tests": ["node --test test/refund.test.mjs"],
    "checks": ["同时发两次相同回调后仅有一条流水"]
  }
}
```

workspace 与会话返回的路径一致。repository 在 Git 根目录与会话根目录不同时填写。dirty 可以用文字列出已有修改。资金、权限、持久化数据、并发和部署属于高风险，写 `risk: "high"`，并提供 intent、non_goals、approach、plan、edge_cases、compatibility 和 blockers。

plan 的每个任务有 title、files、interfaces 和 steps。files、interfaces 可以是一段文字或列表，空列表按省略处理。校验不通过时返回 `invalid-contract`，`missing` 列出要改的位置，下标从 0 开始，例如 `plan[2].title`。

## ZCode 收到的内容

Bridge 把任务书渲染成一份给实现者的计划：标题、工作目录与起点提交、背景与现状、目的、范围与非目标、方案、行为要求（R1、R2…）、异常与边界、兼容要求、需要停下说明的情况、实施计划（任务、文件、接口、步骤）、自测命令和总结要求。checks 供主 Agent 验收使用。代码变化、执行记录和测试结果由 Bridge 采集。

写任务书的方法见仓库 `skills/zcode-bridge/references/task-contract.md`，调研与设计见 `research.md`。

## 返工

定位到缺陷时，用 `zcode_task_review` 提交 changes_requested、rework=true 和 fail 项的修复理由，用 fix {requirements, tests} 写这一轮要增加的要求和测试。Bridge 沿用设备、会话、原任务书和已有测试，附上历次累计且逐条有效的修复要求，起点提交取派发时的当前提交，派发并等待。需要调整业务规则或范围时，提交 changes_requested 并写明问题，确定后用同一 task_id 和当前 version 发送更新后的任务书，checks 和 tests 与原任务保持一致。

## 等待与维护

默认 `wait=true`，一次调用挂到任务结束；`timeout_ms` 留空时预算为 ZCODE_WAIT_MAX_MS（默认 10800000 毫秒）。同一任务上一次等待用满预算后，宿主已配置长等待时，续等一律用全额预算。等待结束后同一回执包含代码变化、执行摘要、测试结果、缺项和 review_id。缺项通过 inspect 的 evidence、execution、history 视图调查。fix.tests 是在最终版本上运行的测试命令，需要新增的测试用例写在 fix.requirements。

发送在请求写到桌面之前失败时，回执给出原因，任务记为 blocked；换会话重新派发时沿用 task_id、带上当前 version。请求可能已经到达桌面时，回执为 send-unconfirmed 并带 reconcile {view, session_id, command_id, device}，按它对账。任务按设备保存，查另一台设备上的任务时带上它的 device。

MCP 进程从本机可访问且起点提交匹配的仓库读取本轮变化，结果在 `evidence.increment`。已有改动单列，新文件按名称列出，预览优先展示代码，每次最多六个文件，每个文件 1200 字符。测试命令把输出写到绝对路径的日志文件时，Bridge 读取日志末尾的汇总判断结果，摘要见 `evidence.test_reports`；测试之后又改过源码的日志标为 stale。读到的结果登记在任务记录上：通过的测试进入 `evidence.refs`，失败的进入 `evidence.failed`，引用形如 `log_…`，任何进程读 `view=evidence` 得到同一份记录，验收时直接引用。所选设备是本进程所在的机器时才读取，判断依据是设备由自己主机上报的名字。其他设备上的任务，increment 为 inspect_repository，由主 Agent 补查。MCP 进程重启或仓库不可达时同样由主 Agent 补查。未完整展示的文件列在 `increment.review`，回执的 next_action 为 read_full_diff 时按它补读完整差异。

等待引擎丢失本次执行的边界时，任务进入 tracking_lost，回执为 unknown 并带 unknown_reason（boundary-scrolled-out、state-unconfirmed 或 no-progress）。用同一任务的 `view=wait` 或 `view=evidence` 恢复。Bridge 核对会话已空闲、本次输入之后没有新的用户输入，再从会话历史取回这一轮的结果，回执带 recovered_from，随后照常验收或返工。桌面仍在运行时续等调用继续挂住。无法确认归属时回执给出 reason，按 next_action 核对原会话历史。

等待模式默认 `auto_compact=true`，可单次关闭。确认任务归属并保存本轮记录后发起原生压缩，accepted 表示已受理。压缩期间下一任务先登记为 queued，以 task_id 续等，实际投递后关联 operation_id。后台派单用 `wait=false`，需要压缩时显式传 `auto_compact=true`。Hub 常驻跟踪，纯 Direct 在本机 Bridge 进程存活期间跟踪，进程重启后以原设备和任务编号恢复。

