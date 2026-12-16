# Hub 0.18.6 手机远控真实浏览器验收（2026-12-16）

## 范围与环境

- 基线提交：`84caba5`；线上 Hub：`0.18.6`（`zcode-bridge status` 的 `hub.version`）。
- 页面：`https://zcode-bridge.ldx9706.cloud/`；登录链接取自 `/tmp/zbr-phone-link.txt`，私密令牌不写入仓库。
- 浏览器：Playwright + `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`，视口 390×844、`isMobile`、`hasTouch`、`zh-CN`、`deviceScaleFactor: 2`（同 `test/pw/harness.mjs` 的 `MOBILE`）。
- 设备：`lidongxindeMacBook-Pro.local`。
- 截图与过程产物：`/tmp/zbr-accept-0186/`，不入库。
- 本单只做验收，未改插件代码；工作区在验收开始时为 clean。

## 步骤 1：新建任务并发送

- 任务首页点「新建任务」后，页面项目选择器显示「选择项目」；展开后项目为杂事、deepseek、zcode-worktree-demo、一点停、CoPlay、comfyui-manju-pipeline、AiLab、realtime-mindmap、创建项目、不在项目中工作，**没有** `/Users/lidongxin/Desktop/杂事/zcode-bridge-acceptance`，按页面默认新草稿继续。
- 输入并发送 `ZBR-0186-新建任务-1797406539125`，页面出现该用户输入与助手回复。
- 页面工作区标识：会话顶部文件夹旁显示 `ZBR-0186 新建任务`。
- `zcode-bridge list` / `history` 查得：会话 ID `sess_6c42ab2d-275b-410a-aed3-831bb03bc5d6`，标题 `ZBR-0186 新建任务`，工作区路径 `/Users/lidongxin/.zcode/workspace/draft-5c6c1dbb-53c2-46a8-9fdc-49deffa59d1f`。标题与页面显示一致，工作区为默认草稿目录。
- 会话历史里 role=user 且 text 恰为该标记的消息：**1 条**（无重复投递）。
- 截图：`/tmp/zbr-accept-0186/r2-01-newtask.png`、`r2-02-picker.png`、`r2-03-step1-reply.png`。

## 步骤 2：后台回收后继续发送

- 同一页面内用页面脚本把 `document.visibilityState` 改为 `hidden` 并派发 `visibilitychange`，保持 55 秒；随后改回 `visible`，派发 `visibilitychange` 与 `pageshow`。
- 页面自行回到原会话，第一条标记、助手回复与会话标题仍在，未刷新、未重选设备、未进失败页；主框架导航次数增量 **0**。
- 再发送 `ZBR-0186-重连后-1797406539126`，页面出现该输入，助手回复明确「这条消息已经正常送达并得到回复」。
- 同一会话历史里 role=user 且 text 恰为该标记的消息：**1 条**；第一条标记的用户输入仍为 **1 条**。会话状态 `idle`，共 6 条消息（2 条 user、4 条 assistant）。
- 截图：`/tmp/zbr-accept-0186/r2-04-hidden.png`、`r2-05-restored.png`、`r2-06-step2-reply.png`。

## 结论与待解决

- 三项线上修复均走通：跨项目新建任务能建立可发送会话；后台连接被回收后同页恢复到原会话且第二条消息正常送达；Hub 汇报版本为 0.18.6、任务存储正常运行。
- 页面控制台仅有 `zcode.z.ai/api/v1/client/configs` 的 CORS 失败与 `Unable to preventDefault inside passive event listener invocation`，与远控链路无关；无页面脚本异常。
- 待解决：
  - 线上项目列表没有 `zcode-bridge-acceptance`，因此本次验证的是默认新草稿；如需验证落到该具体目录，需先让该项目出现在桌面项目列表。
  - 按分工未跑 PW 全套、未跑全量 `npm test`、未做构建与部署；截图与会话证据保留在 `/tmp/zbr-accept-0186/`。
