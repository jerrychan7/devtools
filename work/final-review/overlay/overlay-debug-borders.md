# overlay-debug-borders

- 目标：`Overlay.setShowDebugBorders` 等 Rendering 面板用的 Overlay 命令与 Chrome 159 一致（至少不报「wasn't found」）
- 验收：`overlay/overlay-rendering.conformance.test.ts` 对照 Chrome 159 全绿：前端 Rendering 面板发的 6 条 Overlay 命令都有应答，不再报「wasn't found」
- 状态：待最终审查
- 负责会话：overlay-debug-borders（overlay-debug-borders-9e5565）
- 基准版本：159.0.8154.13（前端 REVISION 3d48567）
- 开始：2026-12-01　最后更新：2026-12-01

由 overlay-others 卡发现（2026-11-30），不在其范围内。

## 差异

### setShowDebugBorders 未注册
- Chrome：159.0.8154.13 实测返回成功
- 我们：报 -32601「wasn't found」
- 用户可感知：Rendering 面板勾选 Layer borders 时，前端控制台有错误
- 能否做、成本：能返回成功（页面画不出合成层边框，按「做不到、没做、部分能做」判断）；同类命令（setShowFPSCounter、setShowPaintRects、setShowLayoutShiftRegions、setShowScrollBottleneckRects、setShowWebVitals）一并核对
- 做错的代价：低
- 推荐：先列出 Rendering 面板发的全部命令，逐条实测
- 实测（Chrome 159.0.8154.13，无头）：前端只在 `OverlayModel#wireAgentToSettings` 发这 6 条：setShowPaintRects、setShowLayoutShiftRegions（参数 `result`），setShowAdHighlights、setShowDebugBorders、setShowFPSCounter、setShowScrollBottleneckRects（参数 `show`）。Chrome 在 Overlay.enable 之前也都返回成功；缺参数报 -32602「Failed to deserialize params.<名> - BINDINGS: mandatory field missing」，非布尔报「bool value expected」。setShowWebVitals 前端不再发送，不处理。
- 处理：已做（2ecab694、875afe4d）：PaintRects、DebugBorders、AdHighlights（ScrollBottleneckRects 起初也在此列，后由 review-overlays 卡重判为部分能做，画阻塞的 wheel/touch 监听与 touch-action 区域：b72db637，limitations 058c1638）依据的是合成器才有的信息（重绘区域、合成层、广告标记、主线程滚动区域），做不到：开启报 -32000，关闭成功，参数错误与 Chrome 相同；写进 limitations
- 决定：按推荐（可逆低成本）

### setShowLayoutShiftRegions 未注册
- Chrome：开启后，每次布局偏移在偏移区域闪一下蓝色（合成器 HUD 绘制）
- 我们：报「wasn't found」
- 能否做、成本：Chromium 系浏览器里 `PerformanceObserver({type: 'layout-shift'})` 能拿到每次偏移的 sources（最多 5 个节点的 previousRect/currentRect），可以在叠加层上画；路线 B 的 inspector_overlay 包不画这个，要自己画（约 100 行，含颜色与持续时间的实测）。sources 只有前 5 个、Firefox/Safari 没有这个条目，所以只是近似。
- 做错的代价：低
- 推荐：A 实现（Chromium 内近似，其他浏览器开启时报不支持）；B 返回成功、记 roadmap 以后做；C 当作做不到报错
- 实测与源码（159.0.8154.13）：区域是本帧所有偏移节点新旧可见矩形的并集，蓝色 alpha 60/255、无边框，50 个 HUD 帧内按整数步长淡出（`LayoutShiftTracker::SendLayoutShiftRectsToHud`、`DebugColors::LayoutShiftRectFillColor`、`kFadeSteps`）；输入后紧接着的偏移不画；Overlay.disable 恢复原调试状态（`InspectorOverlayAgent::disable`）；实测同源 iframe 里的偏移不画
- 处理：已做（67d95274、4966c700、ccbea2c8、8296fe12）：顶层文档的 `layout-shift` 条目 sources 画成一条路径（重叠处只填一次），逐帧按 Chrome 的步长淡出；截图对照 Chrome 一致；没有该条目的浏览器开启时报不支持；sources 至多 5 个写进 limitations
- 决定：A 实现近似绘制（用户 2026-12-01）

### setShowFPSCounter 未注册
- Chrome：开启后在左上角显示「Frame Rendering Stats」面板：已呈现/丢弃/部分呈现帧的时间轴、帧率、GPU 光栅化状态、GPU 内存
- 我们：报「wasn't found」
- 能否做、成本：只能做一部分：用 requestAnimationFrame 能估主线程帧率，但呈现/丢弃帧来自合成器，GPU 状态和内存页面拿不到。按「核心效果做不到就算做不到」判断有争议：帧率能估，「帧渲染统计」本身拿不到
- 做错的代价：低
- 推荐：C 当作做不到报错（核心是合成器的帧统计）；备选 A 用 rAF 画一个简化的帧率面板
- 源码（159.0.8154.13）：`HeadsUpDisplayLayerImpl::DrawFrameThroughputDisplay`（196×91，背景 rgba(0,0,0,217/255)，标题 13px、数值 12px 绿、180 格帧图）、`FrameSorter::GetAverageThroughput`（fps = 正常帧占 180 格比例取整 ÷ 帧间隔），文字每 0.25s 更新；之后是 GPU raster、GPU memory 段
- 处理：已做（fe426868、6af9f19b、ce69aab9）：只画 Frame Rate 段，帧来自 rAF（回调算呈现、错过的刷新间隔算丢弃），布局、颜色、公式照 Chrome；Overlay.disable 和重置时关闭；GPU 段与空闲页读数差异写进 limitations
- 决定：A 用 rAF 画简化面板（用户 2026-12-01）

### 范围外：ui-entries 冒烟测试把内部域当成缺条目（2026-12-01 发现）
- Chrome：不涉及
- 我们：`tests/e2e/smoke/ui-entries.test.ts`「every domain the agent carries out has an entry」失败，缺 `DevtoolsAnywhere`。来源是先前卡片加的内部命令 `DevtoolsAnywhere.mergedHighlights`（`overlay/merged.ts:21`）、`DevtoolsAnywhere.scrollParent`（`core/frames/child-targets.ts:157`），基线 ac806603 已有，与本卡改动无关
- 用户可感知：无，只是测试红
- 能否做、成本：低：测试里排除内部域，或在 `ui-entries.ts` 给它一条说明
- 推荐：由主会话在合入后单独修
- 处理：已修（review-overlays 卡）：测试跳过 agent 之间的内部域 `DevtoolsAnywhere`，它没有前端入口
- 决定：测试里排除内部域（低成本、可逆；review-overlays 卡 O14 处理）

## 进度（2026-12-01）
- 6 条命令全部有应答：4 条做不到（开启报错、关闭成功），布局偏移区域近似绘制，帧率面板简化绘制；对照测试 `overlay/overlay-rendering.conformance.test.ts` 6 项全绿
- 去处：做不到与近似的差异 → `docs/limitations*.md`（rendering-emulation 节）；做了什么 → `CHANGELOG*.md`；决定与原因 → 各提交正文；没有推迟项，roadmap 不变
- 复审：两轮多角度（正确性、生命周期、性能、文档、测试），返工后复审干净
- 相关测试：overlay、overlay-tools、overlay-top-layer、overlay-device、dispatch 通过；ui-entries 冒烟一条失败，基线已有，见上「范围外」，已由 review-overlays 卡修好
