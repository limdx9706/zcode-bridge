# 交付与独立验收

1. 任务受理后保存 task_id、device、operation_id。派单默认等待，超时后用 inspect(view=wait, task_id) 续等。投递状态不确定时用 inspect 的 reconcile 视图传 session_id 和 command_id。重启后用 list 恢复。
2. completed 回执包含 review_id、验收项、执行者声明、工具记录和缺项。execution 视图用 ref 查工具原文，offset 和 limit 翻页。原始历史按输入标识和父消息归属过滤。每次尝试的验证命令带独立退出标记，检查提交、文件变化、命令、退出结果、截断和测试失败信号。
3. 逐项阅读需求和实际 Git 差异，检查并发、异常和回归，再对照测试环境、日志与最终 HEAD。远程无法独立验证的内容标记待查。工具输出证明桌面记录了哪些结果，主 Agent 负责判断测试有效性、覆盖度及最终工作区状态。
4. 调用 zcode_task_review。decision 取 accepted 或 changes_requested。checks 各项给出 id、result、reason 与 evidence 数组。pass 引用当次 evidence.refs 的值。fail 写明位置、触发条件、实测与预期。仅用户明确豁免时使用 skip 并在 authorization 记录授权，结果保留 unverified。
5. 严格模式下，缺项或引用失效会拦截通过，版本冲突后重新查证。待审任务占用同一受管会话，依赖按已验收状态解锁。guided 记录提醒，off 适用于自主控制的流程。用户在桌面和手机的操作独立。

Hub 按目标和工具身份持久化，Direct 按本机数据目录、账号和设备保存。共享同一工具凭据的客户端属于同一身份。跨机器协作统一使用 Hub。任务状态包括 prepared、running、blocked、interrupted、evidence_incomplete、ready_for_review、changes_requested、accepted。状态通过等待与查询同步。供给侧额度或模型错误先恢复服务，随后按任务版本决定是否重试。

通过的命令引用见 evidence.refs，失败的命令引用见 evidence.failed，两者均可查原始日志。evidence.missing 表示缺少可核验记录。ready_for_review 表示材料可供审查，严格模式会拦截带失败项的通过请求。压缩跳过原因见 compaction.reason。
