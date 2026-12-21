# overlay-area-screenshot

- 目标：命令菜单「Capture area screenshot」（`Overlay.setInspectMode` 的 `captureAreaScreenshot`）与 Chrome 一致：拖选区域、画出选框、发 `Overlay.screenshotRequested`，前端随后的 `Page.captureScreenshot` 按区域出图
- 验收：overlay 目录下新增的区域截图对照测试（拖选的输入、选框截图、`screenshotRequested` 的 viewport 参数）全绿；`tests/e2e/overlay-panel.test.ts` 或 smoke 里补一条真实前端里从命令菜单截区域的冒烟测试
- 状态：未开始
- 负责会话：<未领取>
- 基准版本：<开工时填>
- 开始：<未开始>　最后更新：2026-12-22

## 复现与截图

截图不入库，只记生成步骤。

- 测试页：`overlay.conformance.test.ts` 的页面
- Chrome 与我们：`setInspectMode({mode:'captureAreaScreenshot'})` 后用 `Input.dispatchMouseEvent` 拖一个矩形，比较拖动中的选框截图与 `Overlay.screenshotRequested`

## 差异

### 区域截图没有效果
- Chrome：截图工具（ScreenshotTool，`inspect_tools.cc`）接管输入，由叠加层的 `screenshot` 页画出拖选的区域，松开时发 `Overlay.screenshotRequested`（viewport 为拖出的区域）；前端再带 clip 调 `Page.captureScreenshot`。<待实测：按键取消、拖出视口、零面积、缩放下的坐标>
- 我们：返回成功但什么也不做（overlay-inspect-tool 卡已让它不再被当成检查模式；roadmap「区域截图」一条）
- 用户可感知：命令菜单点「Capture area screenshot」毫无反应
- 能否做、成本：能，中：叠加层代码已接入（`drawing.ts`、`inspector-overlay/`），snapDOM 已支持 clip（`domains/page/render.ts`）；新增一个接管输入的工具，参照隔离模式手柄的 `isolation-input.ts`
- 做错的代价：低
- 推荐：做，先实测
- 处理：已按推荐（用户 2026-12-22 定为 0.6.0 内做）
- 决定：做，排入 0.6.0

完成后删掉 roadmap（中英）里「区域截图」一行，写进 CHANGELOG。

## 进度

- 下一步：实测 Chrome 159 的截图工具
- 卡住：无
- 已完成：无
