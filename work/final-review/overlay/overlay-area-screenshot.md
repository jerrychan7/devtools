# overlay-area-screenshot

- 目标：命令菜单「Capture area screenshot」（`Overlay.setInspectMode` 的 `captureAreaScreenshot`）与 Chrome 一致：拖选区域、画出选框、发 `Overlay.screenshotRequested`，前端随后的 `Page.captureScreenshot` 按区域出图
- 验收：`overlay-screenshot.conformance.test.ts`（拖选的输入、选框截图、`screenshotRequested` 的 viewport 参数、Escape）全绿；`tests/e2e/real-frontend.test.ts` 的「Capture area screenshot」冒烟测试（真实前端执行命令、浏览器鼠标拖选、保存的图 200×100）通过
- 状态：待最终审查
- 负责会话：overlay-area-screenshot（worktree overlay-area-screenshot-973b5b）
- 基准版本：Chrome 159.0.8154.13
- 开始：2026-12-22　最后更新：2026-12-22

## 复现与截图

截图不入库，只记生成步骤。

- 测试页与步骤都在 `overlay-screenshot.conformance.test.ts`：`setInspectMode({mode:'captureAreaScreenshot'})` 后用 `Input.dispatchMouseEvent` 或浏览器鼠标拖一个矩形，比较拖动中的选框截图、`Overlay.screenshotRequested` 与页面收到的事件

## 差异

### 区域截图没有效果
- Chrome（实测 159；`inspect_tools.cc` 697–785、`inspector_overlay_agent.cc` 1343–1393）：ScreenshotTool 把输入转给叠加层的 `screenshot` 页（十字光标）。该页 mousedown 记锚点，按住左键（`buttons===1`）的 mousemove 更新，mouseup 时宽高都不小于 5 才 `InspectorOverlayHost.send`；Blink 按 IDLLong 截断，加布局视口滚动（floor），发 `Overlay.screenshotRequested`，scale 为页面缩放（仿真缩放 0.5 时坐标乘 2；CSS zoom、DPR 不影响）。页面收不到按下、左键拖动和松开，收得到不按左键的移动、滚轮和按键；拖动中的 Escape 被吞并取消拖动；拖出视口照常算；工具在请求后保留，直到换模式。前端由 DeviceModeView 接请求截图保存（Chrome 始终有 AdvancedApp），并因 `EXITED_INSPECT_MODE` 把模式设回 none。
- 我们：返回成功但什么也不做（overlay-inspect-tool 卡已让它不再被当成检查模式；roadmap「区域截图」一条）
- 用户可感知：命令菜单点「Capture area screenshot」毫无反应
- 能否做、成本：能，中
- 做错的代价：低
- 推荐：做，先实测
- 处理：已按推荐（用户 2026-12-22 定为 0.6.0 内做）。`screenshot-tool.ts`：绘制层 iframe 加载 `screenshot` 页，工具开着时接管浏览器鼠标（`drawing.ts` 的 takesInput）；Input.dispatchMouseEvent 交给它（按下、左键拖动、松开被吞），请求按 Blink 换算。前端：壳模式外没有 DeviceModeView，`anywhere_app.ts` 自己接 `SCREENSHOT_REQUESTED` 截图保存（不经设备模式）。浏览器鼠标的悬停移动和滚轮事件在工具开着时到不了页面（滚轮仍滚动页面）、壳模式外没有复制成功与否的提示（snackbars 模块对入口不可见）：写进 limitations。roadmap 一行已删，CHANGELOG 已写。
- 决定：做，排入 0.6.0

### Escape 不结束检查模式（顺带发现）
- Chrome：任何工具开着时（检查、高亮、常驻、视口尺寸、暂停工具），没被工具页吞掉的 rawKeyDown Escape 发 `Overlay.inspectModeCanceled`，按键照常给页面，工具不变；无工具不发；Input 的 keyDown 型或不带键码的 Escape 不发（实测 159）
- 我们：从不发
- 用户可感知：检查模式下按 Escape，前端的检查按钮不复位
- 能否做、成本：能，低
- 做错的代价：低
- 推荐：做
- 处理：`tool-keys.ts`：工具开着时按键（Input 与浏览器自己的）先给工具页，未吞的 Escape 发事件。焦点在页面 iframe 里时顶层听不到：写进 limitations。
- 决定：按推荐

## 进度

- 下一步：用户最终审查；通过后删卡
- 卡住：无
- 已完成：实测与对照测试（16 条全绿）、实现、真实前端冒烟、limitations / roadmap / CHANGELOG；一轮复审（正确性与生命周期、Chrome 对照、文档）返工并复审通过：Input 拖动中叠加层 iframe 被页面拿掉重装后不再吞左键移动；滚轮差异与复制提示写进 limitations
- 复审中判为不改的：焦点不会被叠加层 iframe 拿走（mousedown 被页面 preventDefault，对照测试「the page keeping the focus」实测）；每个会话的工具都收到输入与 Chrome 一致（WebDevToolsAgentImpl 依次交给各 overlay agent）；暂停工具（setPausedInDebuggerMessage）原来就不装工具，前端 can_pause=false 不会发非空消息，Escape 在它下面不发事件不可见；捏合缩放带视觉视口偏移时的坐标未实测（页面缩放 2、偏移 0 时实测与 Chrome 一致）
- 内容去向：做了什么 → CHANGELOG（中英）；页面做不到的（悬停移动与滚轮事件、壳模式外无复制提示、iframe 内焦点时的 Escape）→ `docs/limitations*.md` 的 Screenshots；roadmap「区域截图」行已删；各差异的原因 → 提交 38ba5a4f、01e76a85、22c99bae、ffe1511c、67353dd5 的正文；复现步骤 → `overlay-screenshot.conformance.test.ts`
