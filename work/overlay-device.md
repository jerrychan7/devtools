# overlay-device

- 目标：刘海叠加层（`setShowDisplayCutout`）与 Chrome 一致（铰链、窗口控件在 overlay-errors）；前端无入口，排在有入口的卡之后
- 验收：新建 `overlay-device.conformance.test.ts` 全绿
- 状态：进行中
- 负责会话：overlay-device（分支 claude/overlay-device-eb0e94）
- 基准版本：159.0.8154.13（前端 REVISION 3d48567）
- 开始：2026-11-30　最后更新：2026-11-30

由 overlay-others 拆出（用户 2026-11-30）。测试页、截图办法与协议字段对照见 overlay-others 卡（拆分时共用，开工时把本卡相关的抄过来）。绘制采用路线 B（用户 2026-11-30）：由 overlay-drawing 卡把 Chrome 的 inspector_overlay 包接进页面，本卡只算几何数据交给它画；绘制类改动等 overlay-drawing 完成再做。

路径缩写：`agent/` = `packages/devtools-anywhere/src/cdp-agent/`，`overlay/` = `agent/domains/overlay/`，`support/` = `packages/devtools-anywhere/test-support/`；`fe/` = `devtools-frontend.ignore/devtools-frontend/front_end/`，`io/` = `devtools-frontend.ignore/devtools-frontend/inspector_overlay/`（Chrome 叠加层页面的绘制 JS，随 Chrome 发布；路径和盒子由 Blink 的 C++ 算好传给它），`pdl/` = `devtools-frontend.ignore/devtools-frontend/third_party/blink/public/devtools_protocol/domains/`。后三者在本地前端 checkout 里，行号以 `REVISION` 3d48567555b6 为准。

## 协议字段对照

抄自 overlay-others 卡（2026-11-30），只留本卡的命令；「我们」随本卡改动更新。

| 命令 | 字段 | 我们 | 依据 |
|---|---|---|---|
| `setShowHinge` | `hingeConfig`（可选，不给即隐藏） | 支持 | `tools.ts` 的 `setShowHinge` |
| | `hingeConfig.rect`（必填） | 支持：校验同 Chrome，取整（overlay-errors 已修） | `tools.ts` 的 `checkHinge` |
| | `hingeConfig.contentColor`（缺省 rgb(38,38,38)）、`outlineColor`（缺省透明） | 支持（像素对照） | `tools.ts` 的 `drawHinge` |
| `setShowDisplayCutout` | `displayCutoutConfig`（可选，不给即隐藏） | 支持 | `tools.ts` 的 `setShowDisplayCutout` |
| | `….rect`（必填） | 支持；circle 不用它；有负数报错（有对照测试） | `tools.ts` 的 `drawCutout` |
| | `….shape`（pill、notch、circle、rectangle；必填） | 支持；未知形状、缺参数的报错同 Chrome（有对照测试） | `tools.ts` 的 `checkCutout` |
| | `….borderRadius` | 支持（pill） | `tools.ts` 的 `drawCutout` |
| | `….upperRadius`、`….lowerRadius` | 支持（notch，路径自拟） | `tools.ts` 的 `drawCutout` |
| | `….cx`、`….cy`、`….radius` | 支持（circle，按视口坐标） | `tools.ts` 的 `drawCutout` |
| | `….contentColor`（缺省黑） | 支持 | `tools.ts` 的 `drawCutout` |
| `setShowWindowControlsOverlay` | `windowControlsOverlayConfig`（可选；`showCSS`、`selectedPlatform`、`themeColor` 都必填） | 部分：校验、结束高亮与审查模式，同 Chrome；不画标题栏 | `overlay.ts` 的 `setShowWindowControlsOverlay` |

## 差异

### 刘海（display cutout）
- Chrome：<待实测>。绘制在 C++，待对照源码。参数校验已有对照测试（`overlay/overlay-tools.conformance.test.ts:117-131`）
- 我们：四种形状自己画（`overlay/tools.ts:122-150`）：`circle` 只用 cx、cy、radius，不看 `rect`，cx、cy 当视口坐标；`notch` 的路径（上肩外弯、下角圆）是自拟的；缺省黑色，同协议（`pdl/Overlay.pdl:262`）
- 用户可感知：前端用不到。设备模式只在 `hostConfig.devToolsMobileSafeAreaEmulation.enabled` 时发带配置的命令（`fe/models/emulation/DeviceModeModel.ts:1012-1022, 1024-1027`），托管模式的 host config 没有这一项（`fe/core/host/InspectorFrontendHostStub.ts:386-398`），我们的入口也不改它（`packages/devtools-frontend/src/anywhere_app/anywhere_app.ts`），所以前端只发 `setShowDisplayCutout({})`。只有直接发 CDP 的脚本看得到
- 能否做、成本：能，小（估计 20–40 行，几何照实测改）
- 做错的代价：低
- 推荐：推迟到 roadmap，理由：前端无入口；实测若差别明显再顺手改
- 处理：<待定>
- 决定：


### 铰链与刘海在 Trusted Types 页面上画不出
- Chrome：铰链、刘海由 Blink 画在页面之外，不受页面 CSP 影响
- 我们：铰链、刘海（以及仍走 SVG 的其他常驻图形）由 `tools.ts` 的 `draw()` 用 `svg.innerHTML = …` 建出；页面要求 Trusted Types（CSP `require-trusted-types-for 'script'`）时赋值被拦，报 require-trusted-types-for 违规，什么也画不出（overlay-drawing 会话实测，2026-11-30）
- 用户可感知：要求 Trusted Types 的页面上，设备模式里折叠屏的折痕、刘海看不到，控制台多一条违规
- 能否做、成本：能，小：改用 `createElementNS` 逐个建元素（不经 HTML 解析）；或交给绘制层（Chrome 的 inspector_overlay 包里没有铰链、刘海的画法，要自己加）。须在 overlay-drawing 合入后基于新的 `tools.ts` 改，免得和它冲突
- 做错的代价：低，可改回
- 推荐：做，createElementNS，理由：改动最小，不依赖绘制包
- 处理：待定（overlay-errors 收到 overlay-drawing 的通报后记下，不在其范围内）
- 决定：

## 进度

- 下一步：实测本卡各条，写成会失败的对照测试
- 卡住：无
- 绘制层已就绪（overlay-drawing 完成，2026-11-30）：在 `domains/overlay/highlights/` 下加本工具的数据文件，产出 Blink 格式的数据（实测 Chrome 的 `Overlay.getHighlightObjectForTest` 等取样），在 `tools.ts` 的 `draw()` 里作为 `DrawCall`（`['drawXxxHighlight', data]`，方法名见 `inspector_overlay/tool_persistent.ts`）交给 `OverlayDrawing`；grid、flex 是样例。迁过去后本工具就不再走 SVG 层；SVG 层的 `svg.innerHTML` 在要求 Trusted Types 的页面上被拦（实测），迁移顺带解决。
- 已完成：无
