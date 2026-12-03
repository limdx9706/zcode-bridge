# 原生手机远控改造：缺陷账本

模板：

```text
defectId / severity / relatedCases / foundAtSha:
reproductionInitialState / actions / observed / expected:
failureEvidence / classification / rootCause:
changedFiles / fixCommit / rerunCommand / rerunEvidence / closedAt:
```

等级：P0（串账号/设备/会话、丢输入、重复执行、越权、手机打断 Codex 连接）、
P1（无法发送/回答/审批/停止/切设备、Codex 被长等待阻塞、关键页面遮挡）、
P2（违反既定官方视觉/交互标准的非阻断问题）、ENV（环境/外部阻塞，不作为产品缺陷关闭依据）。

---

## 已登记缺陷

（无）

## 环境级限制（不属于产品缺陷，但影响验收表述）

### ENV-01 无 LLM 视觉通道

- foundAtSha: 4a4171a（2026-12-03）
- 现象：主会话与全部可用子代理通道（vision-inspector=individual GLM-5.3-Flash、
  c2v-reviewer=inherit、offpeak GLM-5.3）Read 图片一律返回
  "Media omitted ... model does not support image input"。
- 影响：PW-I 视觉对照、逐屏截图"实际查看"无法用 LLM 视觉完成。
- 处置：本地 OCR 结构化读取（`tools/screenshot-reader.swift` → `bin-derived/screenshot-reader`，
  macOS Vision，输出文本行+几何框+像素采样）作为截图查看方式；OCR+几何+像素可验证
  文本/顺序/截断/颜色值，不能替代审美级判断。涉及"官方视觉对照"的用例结论中
  明确标注 `visualMethod=ocr`；若取得视觉通道，此类用例需真视觉复核后才能改标 PASS。
- 状态：OPEN（环境限制，持续生效）

### ENV-02 桌面单窗口架构

- foundAtSha: 4a4171a（2026-12-03）
- 现象：ZCode 桌面无"新建窗口"入口（文件菜单仅 新建任务/打开工作区/关闭窗口），
  Cmd+N 无效；官方 webRemoteControlManager 按 windowId 管理桥但同一时刻只有一个窗口。
- 影响：计划 2.2.1（同机独立 QA 窗口）不可行；真实目标测试全部走 2.2.3 独占切换，
  每个真实窗口都是预声明维护间隔。
- 状态：OPEN（环境事实）
