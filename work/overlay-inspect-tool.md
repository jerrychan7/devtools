# overlay-inspect-tool

- 目标：检查模式（searchForNode）与其他检查工具的关系与 Chrome 一致：别的工具接管时不再响应悬停与点击，标题栏不结束检查模式
- 验收：`overlay/overlay-device.conformance.test.ts` 或 `overlay.conformance.test.ts` 中新增的对照测试全绿
- 状态：未开始
- 负责会话：<未领取>
- 基准版本：<开工时填>
- 开始：<未开始>　最后更新：2026-12-01

## 复现与截图

- 测试页：`overlay.conformance.test.ts` 的页面
- Chrome 截图、我们的截图：开工时实测

## 差异

由 review-overlays 卡复审发现（读源码，未实测）。`overlay/` = `packages/devtools-anywhere/src/cdp-agent/domains/overlay/`。

### 检查模式下别的工具接管后，悬停与点击仍被拦截
- Chrome：检查模式是工具 SearchingForNodeTool；`highlightNode`、`highlightRect` 等经 `SetInspectTool` 换掉它，之后悬停不换高亮、点击不选中，直到 `hideHighlight` 或 set* 等触发 `PickTheRightTool` 才回到检查模式（`inspector_overlay_agent.cc` 1820-1846、1889 行）；Overlay 未 enable 时 `setInspectMode` 装不上工具，不拦截输入。<待实测>
- 我们：`startInspect` 的监听只看 `stopInspect`，不看 `overlay.ts` 的 `tool`；检查模式中发 `highlightNode` 后，鼠标一动就用悬停元素盖掉，点击仍发 `inspectNodeRequested` 并吞事件；未 enable 时 `setInspectMode` 也开始监听
- 用户可感知：Elements 面板检查模式中悬停 DOM 树节点（前端发 highlightNode）时，鼠标在页面上一动高亮就变
- 能否做、成本：能，小：`tool !== 'search'` 时监听放行
- 做错的代价：低
- 推荐：做，先实测
- 处理：
- 决定：

### 标题栏把检查模式整个结束
- Chrome：`setShowWindowControlsOverlay` 只调 `SetInspectTool`，`inspect_mode_` 不变（777-797 行），之后 `PickTheRightTool` 会回到检查模式。<待实测>
- 我们：`overlay.ts` 的 `setShowWindowControlsOverlay` 调 `stopInspect`，检查模式丢了（overlay-errors 卡起的做法，并入沙箱 iframe 的子代理也依赖它结束检查模式）
- 用户可感知：检查模式中勾选 Application 面板的 WCO 模拟后再改常驻叠加层，Chrome 回到检查模式，我们不回
- 能否做、成本：能，小；子代理那条需要另测
- 做错的代价：低
- 推荐：做，先实测
- 处理：
- 决定：

### 视口尺寸标签（ShowViewSizeTool）与常驻层
- Chrome：视口尺寸标签是另一个工具与叠加层页面（`inspect_tools.cc` 689 行 `OVERLAY_VIEWPORT_SIZE`），显示时是否隐藏常驻层、铰链、刘海 <待实测>
- 我们：`overlay.ts` 只让它收走标题栏，常驻层、铰链、刘海照画
- 用户可感知：开着常驻叠加层时缩放窗口
- 能否做、成本：能，小
- 做错的代价：低
- 推荐：实测后对齐
- 处理：
- 决定：

## 进度

- 下一步：实测两条，写会失败的对照测试
- 卡住：无
- 已完成：无
