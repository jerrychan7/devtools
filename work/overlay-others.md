# overlay-others

- 目标：隔离模式、框架高亮（`highlightFrame`）与 Chrome 一致，并统一三张叠加层卡共用的绘制代码。已拆出：overlay-container-query、overlay-scroll-snap、overlay-device、overlay-merged-frames（用户 2026-11-30）；报错类在 overlay-errors；grid、flex 在各自卡片
- 验收：`packages/devtools-anywhere/src/cdp-agent/domains/overlay/` 下的对照测试全绿（文件名为建议，实测时可调）：新建 `overlay-container-query.conformance.test.ts`、`overlay-scroll-snap.conformance.test.ts`、`overlay-isolation.conformance.test.ts`、`overlay-device.conformance.test.ts`（铰链、刘海、窗口控件）；扩充 `overlay-tools.conformance.test.ts`（框架、共用绘制）与 `overlay-sandboxed.conformance.test.ts`（并入沙箱 iframe 的常驻叠加层）
- 负责会话：<未领取>
- 基准版本：<开工时填>（本轮读代码时：`chrome` 159.0.8154.13，前端 `REVISION` 3d48567555b6）
- 开始：<未开始>　最后更新：2026-11-30

路径缩写：`agent/` = `packages/devtools-anywhere/src/cdp-agent/`，`overlay/` = `agent/domains/overlay/`，`support/` = `packages/devtools-anywhere/test-support/`；`fe/` = `devtools-frontend.ignore/devtools-frontend/front_end/`，`io/` = `devtools-frontend.ignore/devtools-frontend/inspector_overlay/`（Chrome 叠加层页面的绘制 JS，随 Chrome 发布；路径和盒子由 Blink 的 C++ 算好传给它），`pdl/` = `devtools-frontend.ignore/devtools-frontend/third_party/blink/public/devtools_protocol/domains/`。后三者在本地前端 checkout 里，行号以 `REVISION` 3d48567555b6 为准。

## 复现与截图

截图不入库，只记生成步骤；随时可在无头 Chrome for Testing（基准版本）下重新生成。

- 测试页：`support/overlay/others.html`（待建；overlay-grid、overlay-flex 卡的测试页可放同一目录），放：
  - 容器查询：`container-type: inline-size` 的容器，里面有命中它的 @container 规则的后代、命中更内层具名容器的后代、不受查询的后代；再放一个旋转的容器
  - scroll-snap：`scroll-snap-type: both mandatory` 的容器，带经典滚动条，`scroll-padding` 分别用 px 和 %；子项带 `scroll-margin`，`scroll-snap-align` 取 start、center、end 和两值写法；另有 `display: none` 的子项、嵌套滚动容器的子项、shadow root 里的子项、滚出可视区的子项
  - 隔离：`box-sizing: content-box` 且带 padding、border 的元素，一个旋转的元素
  - 框架：一个同源 iframe
  - 窗口控件：`<link rel=manifest>` 指向 `display_override` 含 `window-controls-overlay` 的 manifest，加一个用 `env(titlebar-area-*)` 的同源样式表
  - 并入的沙箱 iframe：复用 `support/frames/frame-link-parent.html` 与 `support/frames/sandboxed-child.html`（往 child 里加容器、snap 元素，或另建 child 页），两侧用 `support/oopif/merged-sides.ts` 的 `chromeSide`、`oursSide`
- Chrome 截图：命令待定。做法：在对照框架（`support/conformance.ts` 的 `launch`、`openPage`）里给 Chrome 一侧发前端实际会发的配置（颜色取自 `fe/core/sdk/OverlayPersistentHighlighter.ts:125-136, 246-257, 277-283` 与 `fe/core/sdk/OverlayModel.ts:513-548, 1074-1080`），再 `Page.captureScreenshot`。第一步先确认 Chrome 的截图里有没有叠加层，没有就另找办法（几何可试 `Overlay.getHighlightObjectForTest`，它对容器带不带 `containerQueryInfo` 待实测）。铰链先 `Emulation.setDeviceMetricsOverride` 到 Pixel 9 Pro Fold 展开的 836×842，配置取 `fe/models/emulation/EmulatedDevices.ts:1781-1792`；隔离的拖动用 `Input.dispatchMouseEvent` 拖同样距离，比较元素的内联 width、height
- 我们的截图：命令待定。同一页面把同样的命令发给我们一侧，`page.screenshot()`（我们的叠加层就在页面 DOM 里）；两侧轮流开关，免得两边的叠加层叠在一起；像素比较用 `support/png-pixels.ts`

## 协议字段对照

按 `pdl/Overlay.pdl` 列本卡相关的命令与字段（grid、flex 的不列）。「支持」：读了并影响绘制；「忽略」：收下不用；「未注册」：回 -32601。依据列的 `tools.ts`、`overlay.ts` 都在 `overlay/` 下。

| 命令 | 字段 | 我们 | 依据 |
|---|---|---|---|
| `setShowContainerQueryOverlays` | `containerQueryHighlightConfigs[].nodeId` | 支持：未知 id 报「Could not find node with given id」（有对照测试）；先解析全部 id，一个错就不改；非元素跳过；并入沙箱 iframe 的 id 交给其代理校验、在页面上画（overlay-merged-frames 卡） | `tools.ts` 的 `set` |
| | `containerQueryContainerHighlightConfig.containerBorder`、`descendantBorder` | 支持：由 Chrome 的绘制代码画，数据同 Blink（overlay-container-query 卡，2026-11-30） | `highlights/container-query.ts` |
| `setShowScrollSnapOverlays` | `scrollSnapHighlightConfigs[].nodeId` | 支持，同上 | `tools.ts` 的 `setShowScrollSnapOverlays` |
| | `scrollSnapContainerHighlightConfig` 的 `snapportBorder`、`snapAreaBorder`、`scrollMarginColor`、`scrollPaddingColor` | 支持：由 Chrome 的绘制代码画，数据同 Blink（overlay-scroll-snap 卡，2026-11-30） | `highlights/scroll-snap.ts` |
| `setShowIsolatedElements` | `isolatedElementHighlightConfigs[].nodeId` | 支持，同上 | `tools.ts` 的 `set` |
| | `isolationModeHighlightConfig.resizerColor` | 支持 | `tools.ts` 的 `isolate` |
| | `….resizerHandleColor` | 忽略（Chrome 叠加层的 JS 也没用到） | `tools.ts` 的 `isolate` |
| | `….maskColor` | 支持 | `tools.ts` 的 `isolate` |
| `setShowHinge`、`setShowDisplayCutout`、`setShowWindowControlsOverlay` | 全部字段 | 支持：由 Chrome 的绘制代码画，与 Chrome 159 像素对照（overlay-device 卡，2026-11-30） | `overlay-device.conformance.test.ts` |
| `highlightFrame`（协议标为 deprecated） | `frameId` | 支持：未知报「Invalid frame id」（有对照测试）；顶层 frame 什么也不画 | `overlay.ts` 的 `frameOwner`、`highlightFrame` |
| | `contentColor` | 支持 | `overlay.ts` 的 `highlightFrame` |
| | `contentOutlineColor` | 支持：1px CSS outline，画在盒外 | `overlay.ts` 的 `Highlighter.paint` |
| `highlightNode`、`setInspectMode` | `highlightConfig.containerQueryContainerHighlightConfig` | 支持（overlay-container-query 卡） | `overlay.ts` 的 Highlighter |
| `disable` | — | 清掉上面全部常驻层 | `overlay.ts` 的 `disable`，`tools.ts` 的 `clear` |
| `DOM.getContainerForNode`（`pdl/DOM.pdl:775-785`） | `nodeId`、`containerName`、`physicalAxes`、`logicalAxes`、`queriesScrollState`、`queriesAnchored` | 支持：与 Chrome 159 实测一致（有对照测试，含并入的沙箱 iframe），overlay-errors 已做 | `agent/core/style/container-query.ts` 的 `containerFor`，`agent/domains/dom/dom.ts` 的 `getContainerForNode` |
| `DOM.getQueryingDescendantsForContainer`（`pdl/DOM.pdl:787-795`） | `nodeId` | 支持：与 Chrome 159 实测一致（overlay-container-query 卡） | `core/style/container-query.ts` 的 `queryingDescendants` |

## 差异

容器查询、scroll-snap、刘海、并入沙箱 iframe 的差异已拆到各自卡片；本卡的「复现与截图」「协议字段对照」暂留作各卡共用参考。

「容器查询：Styles 面板的容器框」「铰链」「窗口控件叠加层」三条已由 overlay-errors 卡修完（2026-11-30，卡已删）：报错和停摆都已消除；剩下的绘制：WCO 标题栏记在 roadmap「Window controls overlay」；`highlightNode` 的容器虚线框已由 overlay-container-query 卡做完。

### Overlay 未 enable 时的工具命令
- Chrome：159.0.8154.13 实测：未 `Overlay.enable` 时 `setShowWindowControlsOverlay` 报「Overlay must be enabled before a tool can be shown」。源码：`third_party/blink/renderer/core/inspector/inspector_overlay_agent.cc` 的 `SetInspectTool`（1890 行起）返回 `InvalidRequest`（-32600）；`highlightNode`、`highlightRect`、`highlightQuad`、`setInspectMode` 等经它的命令应同样报错，待实测
- 我们：Overlay 域不记 enable 状态（`overlay.ts` 的 `enable: () => {}`），这些命令未 enable 也照常执行
- 用户可感知：前端总是先 enable，看不到；只有直接发 CDP 的脚本会发现我们不报错
- 能否做、成本：能，小（记 enabled 标志，经 `SetInspectTool` 的命令先查；估计 10–20 行，加对照测试）
- 做错的代价：低，可改回；若前端有命令在 enable 之前发，会引入新报错，先实测
- 推荐：做，理由：协议语义对齐，成本小
- 处理：待定（overlay-errors 发现，不在其范围内）
- 决定：

以下差异都还没有实测。「我们」是 2026-11-30 读代码得出的现状；「Chrome」只写源码里能确定的部分：叠加层页面的绘制 JS（`io/`）和前端发什么（`fe/`），由 C++ 决定的标「待对照源码」，实际表现一律「<待实测>」。「容器查询：标出被查询的后代」和「并入的沙箱 iframe 里的常驻叠加层」来自 roadmap；原来笼统的「scroll-snap、隔离、铰链、刘海、框架的细节」拆成了下面各条；其余是读代码新发现的。「能否做、成本」里的行数都是估计，「推荐」是实测前的初步意见。

### 隔离模式
- Chrome：<待实测>。源码：`io/highlight_isolated_element.ts:33-71`：整张画布铺 `maskColor`，再 `clearRect` 挖出 (currentX, currentY, currentWidth, currentHeight)；三条 resizer 路径填 `resizerColor`；`resizerHandleColor` 在这段 JS 里没有用到。拖动：新宽高为 `Math.round(起始值 + 位移)`（`io/drag_resize_handler.ts:123-141`），以 px 发回后端（`io/tool_persistent.ts:41-48`）；松开鼠标或触发 mouseout（离开画布）即结束（`io/drag_resize_handler.ts:103-117`）。resizer 的位置大小、currentWidth 取哪个盒、后端怎么写回样式，由 C++ 决定，待对照源码。headless Chrome for Testing 159.0.8154.13 实测（overlay-top-layer 卡，2026-11-30）：拖手柄把尺寸写成 important（`width: 70px !important`）；我们写的不带 `!important`，overlay-top-layer 的对照测试（`overlay-top-layer.conformance.test.ts`）暂时两种都接受
- 我们：
  - 遮罩是 border box 外接矩形四周的四块（`overlay/tools.ts` 的 `isolate`）
  - 手柄是右、下、右下三块 16px（203、231-243 行），`resizerHandleColor` 忽略
  - 手柄的元素只管光标；拖动由顶层窗口上一个捕获阶段的 pointerdown 监听开始（296-311 行），按指针位置找其下的手柄，右下角优先（`tools.ts` 的 `dragHandle`，246-273 行），所以模态 dialog 打开时（其外全部 inert）也能拖；模态 dialog 打开时不显示改尺寸光标（`docs/limitations.md` 的 layout-overlays）
  - 拖动以 `getBoundingClientRect()` 的宽高（border box，含 transform）加位移写进内联 `width`、`height`，不取整、不带 `!important`（260-267 行）：`box-sizing: content-box` 且带 padding、border 的元素，一按下就多出 padding 加 border
  - 只在顶层窗口听 pointermove（进 iframe 就不跟，`docs/limitations.md:463` 已写），在 pointerup 或 pointercancel 时结束；拖动时页面照常收到指针事件
  - 手柄是 `pointer-events: auto` 的 div，挡住其下页面的点击
- 用户可感知：前端没有入口：本 REVISION 里 `highlightIsolatedElementInOverlay`（`fe/core/sdk/OverlayPersistentHighlighter.ts:259`）只有单元测试调用，前端每次更新常驻叠加层都发一个空的 `setShowIsolatedElements`（同文件 337-346、384-391 行）。只有直接发 CDP 的脚本用得到
- 能否做、成本：能，小到中（估计 40–80 行）：尺寸口径照 Chrome 并取整，松开、离开窗口、取消都结束；几何照实测
- 做错的代价：低
- 推荐：修尺寸跳变和结束条件，几何细节推迟到 roadmap，理由：前端无入口
- 补充（overlay-device 会话实测，2026-11-30）：600×400 视口、`maskColor` 半透明绿时，我们与 Chrome 的截图差约 23.7 万像素（几乎整屏），未细查原因；SVG 层的形状已改用 `createElementNS` 逐个建，要求 Trusted Types 的页面上也能画
- 补充（overlay-drawing 后，2026-11-30）：若改由 inspector_overlay 包画（`drawIsolatedElementHighlight`），拖拽结果经 `window.InspectorOverlayHost.send` 回传；`drawing.ts` 现在只挂了空的 `send`，要接成真实的回调（改内联 width/height），且叠加层 iframe 是 `pointer-events: none`，手柄要单独开放点击。
- 补充（overlay-merged-frames 卡，2026-11-30）：
  - 实测（无头 Chrome for Testing 159.0.8154.13，并入沙箱 iframe 里的元素，与顶层同一套绘制）：Chrome 的手柄宽 20px（我们 16px）；Chrome 的遮罩盖在 grid、flex、scroll-snap、容器查询等其他常驻叠加层之上，我们的遮罩在 SVG 层，排在绘制层之下，盖不住它们。`overlay-sandboxed.conformance.test.ts` 的隔离用例因此只看隔离本身
  - 「我们」的行号已过时：现为 `tools.ts` 的 `isolate`、`dragHandle`、`IsolatedBox`；手柄改尺寸经 `resize` 回调（自己的元素直接写内联样式，并入 iframe 的元素经其代理，`merged.ts` 的 `resizeIsolated`）；按在手柄 div 上时 `setPointerCapture`，之后的 pointermove 归它（不这样的话，手柄在并入 iframe 上方时按下后的移动全进了 iframe，实测）
- 处理：<待定>
- 决定：

### 我们的 Input 域在叠加层手柄上
- Chrome：`Input.dispatchMouseEvent` 是真实输入，按在隔离手柄上就拖动它（实测，并入沙箱 iframe 里的元素，159.0.8154.13）
- 我们：`domains/input/input.ts` 的命中测试跳过我们自己的元素（`closestOwn`），落到其下的页面元素；在并入 iframe 上方时事件转进 iframe，手柄拖不动。顶层页面上碰巧能拖（窗口捕获阶段按坐标找手柄）
- 用户可感知：只有直接发 CDP 拖隔离手柄的脚本（前端无隔离入口）
- 能否做、成本：能，小：命中测试遇到我们开放点击的手柄时交给它
- 做错的代价：低
- 推荐：随隔离模式一起做
- 处理：<待定>（overlay-merged-frames 卡发现，不在其范围内）
- 决定：

### 框架（highlightFrame）
- Chrome：<待实测>（C++，待对照源码）。早先实测（提交 915d7b39 的说明，版本未记）：顶层 frame 什么也不画；未知 id 报「Invalid frame id」（有对照测试，`overlay/overlay-tools.conformance.test.ts:115`）。要测：带不带信息标签；对顶层 frame 调用时清不清已有的高亮；outline 的线宽和位置。叠加层 JS 一侧：有 `elementInfo` 才画标签（`io/tool_highlight.ts:185-186`），路径描边线宽 2（`io/tool_highlight.ts:151` 调 `io/highlight_common.ts:276-298`）
- 我们：给 owner 元素的 content box 填色（另三个盒透明），content outline 用 1px 的 CSS outline，画在盒外（`overlay/overlay.ts` 的 `Highlighter.paint`）；不带标签（493-505 行没给 `showInfo`）；顶层 frame 什么也不画，但之前的高亮也不清（497 行只在有 owner 时画）。协议已把它标为 deprecated（`pdl/Overlay.pdl:363-374`）
- 用户可感知：入口是 Sources 面板 Page 树里悬停 frame 节点（`fe/panels/sources/NavigatorView.ts:1515-1525`，颜色为 PageHighlight.Content、ContentOutline，`fe/core/sdk/OverlayModel.ts:1074-1080`）。与 Chrome 的差别 <待实测>
- 能否做、成本：能，小（估计 10–20 行）
- 做错的代价：低
- 推荐：做，实测后对齐
- 处理：<待定>
- 决定：

### highlightNode 的空配置
- Chrome：`highlightNode` 给 `highlightConfig: {}` 时什么也不画（overlay-device 会话实测，基准版本，2026-11-30）
- 我们：同样的命令在 600×400 视口里画出约 11.5 万像素（600×192），未细查画的是什么
- 用户可感知：前端总给颜色，看不到；只有直接发 CDP 的脚本会遇到
- 能否做、成本：能，估计小
- 做错的代价：低
- 推荐：做，照 Chrome 只画给了颜色的部分
- 处理：<待定>
- 决定：

### setInspectMode 缺 highlightConfig
- Chrome：`setInspectMode` 不给 `highlightConfig`（含 `mode: 'none'`）时报「Internal error: highlight configuration parameter is missing」（overlay-device 会话实测，2026-11-30）
- 我们：按空配置照做，返回成功（`overlay.ts` 的 `setInspectMode`）
- 用户可感知：前端总给配置，看不到
- 能否做、成本：能，小；错误码待实测
- 做错的代价：低
- 推荐：做
- 处理：<待定>
- 决定：

### highlightQuad 缺 quad
- Chrome：按反序列化错误报 -32602「mandatory field missing」（读源码，overlay-device 复审，2026-11-30）
- 我们：`params.quad.length` 抛 TypeError（`overlay.ts` 的 `highlightQuad`），原来就在 `areaQuad` 里崩
- 用户可感知：前端总给 quad，看不到
- 能否做、成本：能，小（可用 `overlay/params.ts` 的 `deserialize`）
- 做错的代价：低
- 推荐：做
- 处理：<待定>
- 决定：

### 共用绘制：线宽、点线、变换、页面样式
- Chrome：<待实测>。源码 `io/highlight_common.ts`：按线型描边默认线宽 1，容器框传 2，都平移 0.5px（36-52 行），dashed 为 [3,3]、dotted 为 [2,2]；`drawPath` 描边线宽 2（276-298 行）；路径由 C++ 给出，可以是任意多边形，坐标先取整（`buildPath`，71-122 行，取整在 78、82 行），变换后的元素画成什么形状待对照源码
- 我们：
  - `Shapes` 只有轴对齐的矩形，各盒都取外接矩形（`overlay/tools.ts` 的 `bounds`、`Shapes`），旋转、倾斜的元素画成外接矩形
  - SVG 描边默认 1px，坐标不取整、不平移半像素；dotted 当 dashed，画成「3 3」（45-57、63-66 行）
  - 形状只写表现属性（fill、stroke），页面 CSS 里针对 rect、path、line 的规则会盖过它们（39-61 行；highlightNode 的 `quad()` 用内联样式防了这一点，`overlay/overlay.ts` 的 `Highlighter.quad`）
  - 只要有任一常驻层，每帧都重算一遍（铰链、刘海已交给绘制层，overlay-device 卡）
- 用户可感知：<待实测>
- 能否做、成本：能，小（估计 20–40 行）：形状改用内联样式，线宽、点线、取整照 Chrome，需要时画四边形，静止时不空转。`Shapes` 与 grid、flex 共用：overlay-flex 卡的「线型与线条位置」、overlay-grid 卡的「边框、背景的范围与像素对齐」「变换与缩放」是同一处代码，宜只做一次，谁先做谁改
- 做错的代价：低
- 推荐：做
- 处理：<待定>
- 决定：

### 共用绘制：高设备像素比下描边落在半像素网格（待实测）
- Chrome：<待实测>
- 我们：scroll-snap 取整调查（2026-11-30）时顺带看到：4 倍设备像素比下，我们的叠加层描边似乎只落在半像素网格上，疑似绘制画布没按设备像素比缩放。未测实
- 用户可感知：<待实测>（高分屏上线条可能偏粗或发虚）
- 能否做、成本：<待评估>
- 做错的代价：<待评估>
- 推荐：先在 2、3、4 倍设备像素比下与 Chrome 截图对比确认
- 处理：<待定>
- 决定：

## 进度

- 下一步：
  1. 确认 Chrome 的 `Page.captureScreenshot` 带不带叠加层，定截图办法，建测试页
  2. 逐条实测，填「Chrome」栏，写成会失败的对照测试
  3. 找基准版本标签（如 `refs/tags/159.0.8154.13`）的 Chromium C++ 源码（如 `third_party/blink/renderer/core/inspector/inspector_overlay_agent.cc`、`inspector_highlight.cc`），补齐「待对照源码」
- 拆卡（已按此拆，用户 2026-11-30）：
  - overlay-container-query：容器查询两条（含 `DOM.getContainerForNode`、`DOM.getQueryingDescendantsForContainer`）
  - overlay-scroll-snap：scroll-snap 三条
  - overlay-device：铰链、刘海、窗口控件
  - overlay-merged-frames：并入沙箱 iframe 的常驻叠加层，连带 grid、flex 的转发（那两张卡已写明归这里）
  - 本卡留隔离、框架、共用绘制（共用绘制也牵涉 grid、flex 的 `Shapes`）
  - 先后按前端能否触达：有入口的（容器查询、scroll-snap、铰链、窗口控件、框架、沙箱 iframe）先做，只有直接发 CDP 才用得到的（隔离、刘海）后做；同时进行的卡最多 2 张，拆出的卡排队
- 跨卡事项：
  - overlay-grid 卡为标签类差异提了「路线 B」（在页面里跑前端构建出的 inspector_overlay 包，我们只算 C++ 那半的数据），已采用（用户 2026-11-30），由 overlay-drawing 卡实现。若采用，本卡的绘制类差异（共用绘制、scroll-snap 的填充与对齐点、窗口控件的按钮条、容器框的线宽）都随 Chrome 的绘制代码解决，只剩路径和盒子要算；拍板前本卡的绘制类改动先别做
  - overlay-grid 卡记的「顶层元素里的 grid」（叠加层被模态 dialog、popover、全屏元素盖住）对本卡所有叠加层同样成立，另开卡片 overlay-top-layer（用户 2026-11-30），本卡不重复记
  - `tools.ts` 三张卡都要改：overlay-flex 卡打算把 flex 拆到自己的文件；本卡实现时同样把容器查询、scroll-snap、隔离、设备类（铰链、刘海、窗口控件）各拆出去，免得互相冲突
- 卡住：无。本地没有 Chromium 的 C++ 源码，由 C++ 决定的几何都标了「待对照源码」
- 已完成：无（本轮只读代码补全卡片，未实测、未提交）
