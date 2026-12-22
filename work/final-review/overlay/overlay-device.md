# overlay-device

- 目标：刘海叠加层（`setShowDisplayCutout`）与 Chrome 一致；铰链、刘海在要求 Trusted Types 的页面上画得出；窗口控件叠加层画出标题栏（overlay-errors 记为未画）
- 验收：新建 `overlay-device.conformance.test.ts` 全绿
- 状态：待最终审查
- 负责会话：overlay-device（分支 claude/overlay-device-eb0e94）
- 基准版本：159.0.8154.13（前端 REVISION 3d48567）
- 开始：2026-11-30　最后更新：2026-11-30

由 overlay-others 拆出（用户 2026-11-30）。测试页、截图办法与协议字段对照见 overlay-others 卡（拆分时共用，开工时把本卡相关的抄过来）。绘制采用路线 B（用户 2026-11-30）：由 overlay-drawing 卡把 Chrome 的 inspector_overlay 包接进页面，本卡只算几何数据交给它画；绘制类改动等 overlay-drawing 完成再做。

路径缩写：`agent/` = `packages/devtools-anywhere/src/cdp-agent/`，`overlay/` = `agent/domains/overlay/`，`support/` = `packages/devtools-anywhere/test-support/`；`fe/` = `devtools-frontend.ignore/devtools-frontend/front_end/`，`io/` = `devtools-frontend.ignore/devtools-frontend/inspector_overlay/`（Chrome 叠加层页面的绘制 JS，随 Chrome 发布；路径和盒子由 Blink 的 C++ 算好传给它），`pdl/` = `devtools-frontend.ignore/devtools-frontend/third_party/blink/public/devtools_protocol/domains/`。后三者在本地前端 checkout 里，行号以 `REVISION` 3d48567555b6 为准。

## 复现与截图

截图不入库，步骤已写进 `overlay/overlay-device.conformance.test.ts`：600×400 白页，命令先发 Chrome 一侧截全屏（裁剪截图里没有 Chrome 的叠加层），关掉，再发我们一侧截图，逐像素比较（`support/png-pixels.ts`）。

## 协议字段对照

| 命令 | 字段 | 我们 | 依据 |
|---|---|---|---|
| `setShowHinge` | `hingeConfig`（可选，不给即隐藏） | 支持；`rect` 必填，取整，负数报「Invalid hinge rectangle.」 | `tools.ts` 的 `checkHinge` |
| | `contentColor`（缺省 rgb(38,38,38)）、`outlineColor`（缺省透明） | 支持，由 Chrome 的 `drawHighlight` 画，像素一致 | `highlights/device.ts` 的 `hingeHighlight` |
| `setShowDisplayCutout` | `displayCutoutConfig`（可选，不给即隐藏） | 支持 | `tools.ts` 的 `checkCutout` |
| | `rect`（Rect，double）、`shape`（必填） | 支持：先查形状再查几何，几何取整 | 同上 |
| | `borderRadius`、`upperRadius`、`lowerRadius`、`cx`、`cy`、`radius`（int32） | 支持：小数、越界按 Chrome 的反序列化错误报（-32602） | `params.ts` 的 `deserialize` |
| | `contentColor`（缺省黑） | 支持 | `highlights/device.ts` 的 `cutoutHighlight` |
| `setShowWindowControlsOverlay` | `windowControlsOverlayConfig`（`showCSS`、`selectedPlatform`、`themeColor`） | 支持：由 Chrome 的 `windowControlsOverlay` 画，三个平台像素一致；作为 inspect tool 被别的命令取代 | `overlay.ts` 的 `setShowWindowControlsOverlay` |

## 实测结果（无头 Chrome for Testing 159.0.8154.13，对照 `refs/tags/159.0.8154.13` 源码）

- 刘海、铰链都由 Blink 交给叠加层页面的 `drawHighlight` 画，一条路径一次调用，先铰链后刘海，画在 inspect tool 与常驻工具之后（`inspector_overlay_agent.cc` 的 `Hinge::Draw`、`DisplayCutout::Draw`、1472-1484 行），设置时 `setOverlay('highlight')`
- 刘海几何：circle 是围绕 cx、cy 的四段三次贝塞尔（kappa 0.5522847498），不用 `rect`；其余是矩形加四个二次曲线圆角，上两角用 upperRadius、下两角用 lowerRadius，pill 两者都取 borderRadius，rectangle 给了半径也会圆角；半径不超过短边一半。数字按 int 取（rect 截断，半径是 int32，带小数直接报反序列化错误）
- 参数反序列化：类型错误按消息里字段的顺序报，嵌套对象就地检查，缺失的必填字段按字段名字母序报（如 RGBA 缺 g、b 报 b）
- 窗口控件：`WindowControlsOverlayTool` 是 inspect tool，把配置交给 `drawWindowControlsOverlay`。hideHighlight 不撤（`HideOnHideHighlight` 为 false）；highlightNode、Rect、Quad、Frame、setInspectMode、各 set*Overlays（`PickTheRightTool`）、开了尺寸提示时的 resize、disable 都会换掉它；设铰链或刘海时叠加层页面切到 highlight，标题栏也没了，之后撤掉铰链也不回来（实测）

## 差异

### 刘海（display cutout）
- Chrome：见实测结果
- 我们：原先 SVG 自己画，notch 是自拟的上肩外弯；现改为按 Blink 的路径算好交给绘制层（`highlights/device.ts`），像素与 Chrome 一致（曲边只差抗锯齿：页面里 canvas 的抗锯齿按四分之一级量化，Chrome 自己的更细，对照测试容差 64）
- 处理：已做（54a2abde）
- 决定：做（推荐「推迟」改为做：改由绘制层画后成本很小）

### 铰链与刘海在 Trusted Types 页面上画不出
- Chrome：铰链、刘海由 Blink 画在页面之外，不受页面 CSP 影响
- 我们：铰链、刘海交给绘制层（iframe 里跑 inspector_overlay 包，已验证不受 Trusted Types 影响）；留在 SVG 层的隔离模式改用 `createElementNS` 逐个建元素。对照测试在 CSP `require-trusted-types-for 'script'` 页面上画出且无违规
- 处理：已做（54a2abde）
- 决定：做，交给绘制层（推荐的 createElementNS 只用于仍在 SVG 层的隔离模式）

### 窗口控件叠加层不画标题栏
- Chrome：见实测结果
- 我们：原先只校验、结束高亮；现由绘制层在 `windowControlsOverlay` 模式下画，生命周期照 Chrome 的 inspect tool
- 处理：已做（cacc0535、05972901）
- 决定：做

### 刘海参数的反序列化
- Chrome：半径、cx、cy、radius 为 int32，小数报「Failed to deserialize … int32 value expected」；缺 rect、shape 类型不对等都按反序列化错误报
- 我们：原先收小数、缺 rect 抛 TypeError；现按 Chrome 的规则（`params.ts`），铰链共用
- 处理：已做（54a2abde）：`overlay/params.ts` 的 `deserialize`，`tools.ts` 的 `checkHinge`、`checkCutout`；错误对照在 `overlay-tools.conformance.test.ts` 的「errors match Chrome」
- 决定：做

## 进度

- 下一步：用户最终审查
- 复审：正确性、生命周期、文档三个角度，问题已改（窗口控件在失败命令、暂停消息、会话重置、resize 时的行为），复审到无问题
- 卡住：无
- 范围外发现，已写进 overlay-others 卡：隔离模式与 Chrome 的像素差很大；`highlightNode` 空配置时我们画出东西而 Chrome 不画；`setInspectMode` 不给 `highlightConfig` 时 Chrome 报「highlight configuration parameter is missing」，我们按空配置照做
- 测试锁下跑过 `domains/overlay/` 全部对照测试（102 个）与 dispatch 测试，全绿
- review-overlays 卡返工：同屏一个工具、一个叠加层页面（0cf98c92）——铰链、刘海在常驻层页面与标题栏页面不画，标题栏在 Overlay.enable 前报 -32600、隐藏后在铰链/刘海撑着时留下；WCO 配置按绑定反序列化（a2d70b03）；并入沙箱 iframe 不画标题栏（e2fb00df）；奇数短边刘海用例（Chrome `inspector_overlay_agent.cc:358` 用浮点 /2，与我们一致）；之后 overlay-inspect-tool 卡（f3430405）：铰链、刘海只在高亮页画；视口尺寸标签改用 Chrome 的 viewportSize 页与工具，显示的一秒内其他层都不画。
- 已完成：实测、对照测试、实现（54a2abde、cacc0535、05972901）、文档（0d725bad）
