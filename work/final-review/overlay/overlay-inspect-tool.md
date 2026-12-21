# overlay-inspect-tool

- 目标：检查模式（searchForNode）与其他检查工具的关系与 Chrome 一致：别的工具接管时不再响应悬停与点击，标题栏不结束检查模式
- 验收：`overlay/overlay-device.conformance.test.ts` 或 `overlay.conformance.test.ts` 中新增的对照测试全绿
- 状态：待最终审查
- 负责会话：overlay-inspect-tool
- 基准版本：Chrome 159.0.8154.13
- 开始：2026-12-21　最后更新：2026-12-21

## 复现与截图

- 测试页：`overlay.conformance.test.ts` 的页面（输入）、`overlay-device.conformance.test.ts` 的页面（视口尺寸标签截图）、`overlay-sandboxed.conformance.test.ts` 的沙箱页（并入 iframe）
- 实测：无头 Chrome for Testing 159.0.8154.13，源码 `refs/tags/159.0.8154.13` 的 `inspector_overlay_agent.cc`、`inspect_tools.cc`

## 差异

由 review-overlays 卡复审发现（读源码，未实测）。`overlay/` = `packages/devtools-anywhere/src/cdp-agent/domains/overlay/`。

### 检查模式下别的工具接管后，悬停与点击仍被拦截
- Chrome（实测）：检查模式是工具 SearchingForNodeTool，只有它装着时才吃输入。`highlightRect`/`highlightQuad`（QuadHighlightTool）换掉它后，悬停、点击都交给页面，直到 `hideHighlight` 等 `PickTheRightTool`（`inspector_overlay_agent.cc` 1820-1846）。`highlightNode`/`highlightFrame`（NodeHighlightTool）的 `HideOnMouseMove` 为真（`inspect_tools.cc` 384）：鼠标第一次划过页面时这次移动交给页面，同时 PickTheRightTool（1387-1390）结束高亮、回到检查模式；不在检查模式时也一样会结束高亮。未 enable 时 `setInspectMode` 返回成功、记下模式但装不上工具（1889 行 SetInspectTool 要求 enabled），不拦截输入；之后 `Overlay.enable` 本身不挑工具，下一个挑工具的命令才开始检查。
- 我们：`startInspect` 的监听只看 `stopInspect`，不看 `overlay.ts` 的 `tool`；检查模式中发 `highlightNode` 后，鼠标一动就用悬停元素盖掉，点击仍发 `inspectNodeRequested` 并吞事件；未 enable 时 `setInspectMode` 也开始监听
- 用户可感知：Elements 面板检查模式中悬停 DOM 树节点（前端发 highlightNode）时，鼠标在页面上一动高亮就变
- 能否做、成本：能，小：`tool !== 'search'` 时监听放行
- 做错的代价：低
- 推荐：做，先实测
- 处理：`startInspect` 的监听只在 `tool === 'search'` 时吃输入（rAF 里也再查一次）；新增 `hideOnMouseMove`：`tool === 'highlight'` 时监听各帧 pointermove，划过页面（不含我们自己的 UI）就藏高亮并 `pickTool()`，触发它的那次移动用 WeakSet 标记，检查模式的监听不再接手。对照测试：`overlay.conformance.test.ts`「inspect mode hands the input to the tool that takes its place, as in Chrome」，旧代码失败、新代码通过。
- 决定：按推荐做（可逆低成本）。

### 标题栏把检查模式整个结束
- Chrome（实测）：`setShowWindowControlsOverlay` 只调 `SetInspectTool`，`inspect_mode_` 不变（777-797 行）：标题栏显示期间输入交给页面，之后常驻叠加层命令等 `PickTheRightTool` 回到检查模式；不带配置（隐藏）是 `SetInspectTool(nullptr)`，没有工具，同样等下一次挑选。并入的沙箱 iframe 里点击也遵循这一规则（同一个 overlay agent）。
- 我们：`overlay.ts` 的 `setShowWindowControlsOverlay` 调 `stopInspect`，检查模式丢了（overlay-errors 卡起的做法，并入沙箱 iframe 的子代理也依赖它结束检查模式）
- 用户可感知：检查模式中勾选 Application 面板的 WCO 模拟后再改常驻叠加层，Chrome 回到检查模式，我们不回
- 能否做、成本：能，小；子代理那条需要另测
- 做错的代价：低
- 推荐：做，先实测
- 处理：`setShowWindowControlsOverlay` 不再 `stopInspect`。并入沙箱 iframe 的子代理收到扇出的命令后只藏高亮、`setTool('none')`（检查模式保留但不吃输入）；页面记下 `mergedUntooled`，下次 `pickTool` 时向各子代理发 `Overlay.setPausedInDebuggerMessage`（在我们这里只做挑工具），子代理随之回到检查模式。对照测试：`overlay-sandboxed.conformance.test.ts`「inspect mode picks no node in a sandboxed iframe under the title bar, and does again once picked, as in Chrome」，旧代码失败、新代码通过；页面本身的情形在上一条的测试里（title bar / grid list 两步）。
- 决定：按推荐做。

### 视口尺寸标签（ShowViewSizeTool）与常驻层
- Chrome（实测截图）：视口尺寸标签是另一个工具与叠加层页面（`inspect_tools.cc` 685-695，`OnResizeTimer` 1722-1734）：显示的一秒内只有标签，常驻叠加层、铰链、高亮都不画，输入交给页面；一秒后 PickTheRightTool（高亮随之没了，铰链也不再画——它只在高亮的页面画）。`SetInspectTool` 要求 enabled，未 enable 时缩放不出标签。标签由叠加层代码 `drawViewSize` 画（14px、右上角半透明白底）。
- 我们：`overlay.ts` 只让它收走标题栏，常驻层、铰链、刘海照画
- 用户可感知：开着常驻叠加层时缩放窗口
- 能否做、成本：能，小
- 做错的代价：低
- 推荐：实测后对齐
- 处理：去掉自绘的 OwnLayer 标签，改为 `OverlayDrawing` 的 `viewportSize` 页（`drawViewSize`），与 Chrome 逐像素一致；缩放时（仅 enabled）藏高亮、装 `viewSize` 工具，一秒后藏高亮并 `pickTool()`；`applyTool` 的铰链/刘海只在 `highlight` 页画。对照测试：`overlay-device.conformance.test.ts`「the viewport size and a mouse move take the other overlays away, as in Chrome」（含未 enable 无标签、highlightNode 遇鼠标移动消失），旧代码失败、新代码通过。原 `overlay.conformance.test.ts` 里只查自绘标签文字的测试删去。
- 决定：按推荐做。
- 并入沙箱 iframe：页面装上 quad 或视口尺寸工具且在检查模式时，向子代理发不带配置的 `setShowWindowControlsOverlay`（子代理只藏高亮、不装工具），下次 pick 再让它们挑回来（复审后补，见下）。

### 顺带发现：`captureAreaScreenshot` 被当成检查模式
- Chrome：`setInspectMode` 的 `captureAreaScreenshot` 装 ScreenshotTool：拖出区域后发 `Overlay.screenshotRequested`，前端再截图（`inspect_tools.cc` 697 起）。前端的 emulation-meta 已加载，命令菜单里的「Capture area screenshot」会发它。
- 我们：和 `searchForNode` 一样开始检查，点击发 `inspectNodeRequested`，前端会跳到 Elements 选中节点。
- 能否做、成本：能，中（要一个接管输入的拖选层和 `screenshotRequested`，再接 `Page.captureScreenshot` 的 clip）
- 处理：本卡先让它不再检查（返回成功、不装工具、不拦输入；pick 时不选常驻层工具，Chrome 的 ScreenshotTool 排在它前面），区域截图工具记 roadmap；后由 overlay-area-screenshot 卡实现（screenshot-tool.ts），roadmap 一行已删。
- 决定：按「能做没做：返回成功并记路线图」处理。

## 进度

- 下一步：等用户最终审查
- 卡住：无
- 已完成：
  - f3430405：检查模式只在自己的工具装着时吃输入；高亮遇鼠标移动结束；标题栏不结束检查模式（含并入沙箱 iframe）；视口尺寸标签改为 Chrome 的 viewportSize 页与工具
  - b8efb1da：captureAreaScreenshot 不再当检查模式，区域截图记 roadmap
  - 复审返工（三个只读子代理：正确性与生命周期、Chrome 对照、文档）：同一次移动的 mousemove 不再被吞；未 enable 时缩放仍在一秒后 pick；只有鼠标的 pointermove 结束高亮；captureAreaScreenshot 下 pick 不选常驻层；quad 与视口尺寸工具也让并入 iframe 让出输入（删去对应 roadmap 行）；测试清理挪进 finally；过时注释（CHANGELOG 原措辞经核对已相符，未改）
  - 二轮复审后 5c7339ee：session reset 清 captureAreaScreenshot 标志；笔的移动也结束高亮（CDP 把笔作鼠标事件发，Chrome 查 kMouseMove），只排除触摸。三角度二轮复审通过。
  - 未单独测：视口尺寸工具让并入 iframe 让出输入，与 highlightRect 走同一分支（`setTool`），后者有沙箱对照测试。
