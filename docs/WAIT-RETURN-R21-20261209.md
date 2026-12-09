# R21：原生等待额度与完成返回分项核验

日期：2026-12-09。生产Hub：0.8.4。本文记录已核实的事实与待修复要求，不代表已修复或部署。

## 额度检查：通过本次样本

Codex聊天01a25849-2500-7a21-aed2-44dfbefd1f4a在北京时间17:45:35.552直接调用原生zcode_wait，句柄op_842eb137a00c909b58a089cc，18:17:18.281由用户中断，持续1902.8秒。发起调用的模型响应入账后至中断前，本地新增token_usage_record为0，没有functions.wait或sleep循环。验证了本次原生挂起期间没有继续调用模型；不把此结果解释为账户内其他聊天也没有消耗。

日志：`~/.codex/sessions/2026/12/09/rollout-2026-12-09T13-34-26-01a25849-2500-7a21-aed2-44dfbefd1f4a_01a2594b-c122-7fd1-84ce-c99c45acfcc1.jsonl`。

## 完成返回检查：不通过

关联聊天：01a254e2-66ff-7411-aa08-70dad0a97d52（盘点并补齐YDT工作流工具）。其任务会话sess_223e8839-f96d-4ea1-9575-1ef28d5f6415，句柄op_a59520ea6f194c164d5ddef9。

| 时间（北京时间） | 已核实事件 |
|---|---|
| 17:51:57.355 | 原生zcode_wait开始，预算3小时 |
| 18:01:26.328 | ZCode最终回复completed时间戳 |
| 18:04:37.005 | 用户中断等待，当时尚未返回 |
| 18:05:56.195 | Hub operations.json的result_at，识别延迟269867ms |
| 18:05:59.017 | 同一句柄另一次原生短wait返回completed，约0.1秒 |
| 18:21:29 | 本聊天再次原生wait(1000ms)请求在Nginx记为499；客户端21.017秒后返回unknown/upstream-unreachable |
| 18:21:58 | 独立Node进程向相同Hub、同一路径、同一句柄POST wait(1000ms)，351ms返回HTTP200/completed |

18:21的复验没有重新投递任务，未触发ZCode模型。21秒失败与351ms成功是两次先后请求，不能据此断言一定为连接池缺陷，也不能把间歇性故障说成持续无法取回。

服务端依据：`/opt/zcode-bridge/data/operations.json`，Nginx access.log，`docker logs --timestamps zcode-bridge-hub`。桌面最终回复时间与Hub result_at已分别核对。原始挂起调用在Hub识别完成之前被用户中断，所以这份证据证明“完成识别严重延迟”，没有证明“Hub已返回completed而Codex仍不恢复”。

## 连接证据及边界

18:01:36、18:03:58、18:05:36附近三个设备上游几乎同时发生heartbeat-timeout并重连，下游也发生heartbeat stale；队列历史中存在约95–120秒的上游调用。说明检测依赖的连接/请求链路不稳定，不能认定是桌面模型仍在执行。

18:20即时资源检查：容器CPU约0.43%、内存111.8MiB/256MiB、OOM=false、重启0次，宿主load低。该瞬时样本不能排除故障时刻的事件循环停顿或网络异常。现有观测没有完整覆盖网络、事件循环、请求发送和请求返回四段，底层频繁断线根因尚未确定。

另一条R20句柄op_842eb137a00c909b58a089cc在18:19–18:20仍为working；桌面权威state显示primaryTurn运行中，未见最终回复。不要把它与上述已经完成的YDT句柄混为同一个故障。

## 修复要求与代码入口

1. `hub/hub-wait-engine.mjs`、`lib/session-service.mjs`、`hub/upstream.mjs`：状态检测采用统一deadline，涵盖排队、连接、history、inspect、detach；超时取消未执行读任务，防止迟到RPC占住后续检测。断连恢复后优先重新核对待完成任务，不把读取失败当completed。每次读取有独立上限，不能直接把240秒HTTP分片当一次RPC上限。
2. `lib/execution-wait.mjs`：保留权威完成判据、后台工作/Goal/子代理门控；同句柄waiter要各自遵守预算。审查当前等待driver.promise的Promise.race只有驱动者与自身abort、缺少挂起waiter自身deadline的路径；用受控测试证明短waiter不会被长driver拖延。终态转换通知所有waiter，不必等待无关RPC/连接重建结束。
3. `lib/bridge.mjs`：缓存终态取回与长连接恢复分开验证；针对已确认的间歇性失败保留实际attempts、transport error、请求id，不把一次预算耗尽后的失败写成“连续3次网络失败”。保留同句柄续等，不重发任务，不回退模型轮询。
4. 增加不含凭据的关联追踪：request_id/operation_id/target/generation、请求入站/排队/读取/判定/HTTP返回时间、重连与事件循环延迟；由相同请求id串起Nginx→Hub→MCP，才能区分“未检测完成”“HTTP未送达”“客户端未接收”“宿主未继续”。不能只靠相近时间猜测原生失败对应的内部原因。

验证必须分别覆盖：受控完成后所有waiter及时收到结果；同句柄长短waiter预算隔离；读取卡住/掉线恢复；已缓存completed的取回；用户取消不停止底层任务。真实验收沿原生MCP调用完成一项实际工作，同时记录桌面完成、Hub识别、HTTP返回、Codex继续四个时间点与等待期间模型用量。正常链路目标为最终回复后30秒内返回；网络故障单独标明，不混入正常延迟通过样本。

不采用sleep+read_session，也不通过重新采样或定时启动模型来换取“看上去有唤醒”。本次只记录证据与修改要求，未改动正在由ZCode开发的R20源文件，未部署生产。
