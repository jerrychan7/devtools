# overlay-others

- 目标：容器查询、scroll-snap、隔离、铰链、刘海（display cutout）、窗口控件（Window Controls Overlay）、框架叠加层与 Chrome 一致；并入的沙箱 iframe 也能显示常驻叠加层。grid、flex 的绘制归 overlay-grid、overlay-flex 两张卡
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
| `setShowContainerQueryOverlays` | `containerQueryHighlightConfigs[].nodeId` | 支持：未知 id 报「Could not find node with given id」（有对照测试）；先解析全部 id，一个错就不改；非元素跳过；并入沙箱 iframe 的 id 跳过 | `tools.ts:362-373, 402-406` |
| | `containerQueryContainerHighlightConfig.containerBorder`（`LineStyle`：`color`；`pattern` 为 dashed、dotted，缺省实线） | 支持：border box 外接矩形，1px，dotted 画成虚线 | `tools.ts:63-66, 138-143` |
| | `containerQueryContainerHighlightConfig.descendantBorder` | 忽略 | `tools.ts:138-143` |
| `setShowScrollSnapOverlays` | `scrollSnapHighlightConfigs[].nodeId` | 支持，同上 | `tools.ts:407-411` |
| | `scrollSnapContainerHighlightConfig.snapportBorder` | 支持，且照 `pattern` 画虚线（Chrome 的 JS 固定实线） | `tools.ts:165` |
| | `….snapAreaBorder` | 支持，描在 border box 上 | `tools.ts:177` |
| | `….scrollMarginColor` | 支持，铺满 border box 加 scroll-margin | `tools.ts:170-176` |
| | `….scrollPaddingColor` | 支持 | `tools.ts:158-164` |
| `setShowIsolatedElements` | `isolatedElementHighlightConfigs[].nodeId` | 支持，同上 | `tools.ts:412-416` |
| | `isolationModeHighlightConfig.resizerColor` | 支持 | `tools.ts:252` |
| | `….resizerHandleColor` | 忽略（Chrome 叠加层的 JS 也没用到） | `tools.ts:233-277` |
| | `….maskColor` | 支持 | `tools.ts:241-245` |
| `setShowHinge` | `hingeConfig`（可选，不给即隐藏） | 支持 | `tools.ts:417-423` |
| | `hingeConfig.rect`（`DOM.Rect`：x、y、width、height；必填） | 支持：有负数报「Invalid hinge rectangle.」（有对照测试）；宽或高为 0 什么也不画；缺了不报错，之后重画循环抛错 | `tools.ts:418-421, 330-338` |
| | `hingeConfig.contentColor`（缺省深色） | 部分：给了才填，缺省不填 | `tools.ts:335` |
| | `hingeConfig.outlineColor`（缺省透明） | 支持，1px | `tools.ts:336` |
| `setShowDisplayCutout` | `displayCutoutConfig`（可选，不给即隐藏） | 支持 | `tools.ts:424-428` |
| | `….rect`（必填） | 支持；circle 不用它；有负数报错（有对照测试） | `tools.ts:181-216` |
| | `….shape`（pill、notch、circle、rectangle；必填） | 支持；未知形状、缺参数的报错同 Chrome（有对照测试） | `tools.ts:217-224` |
| | `….borderRadius` | 支持（pill） | `tools.ts:187-193` |
| | `….upperRadius`、`….lowerRadius` | 支持（notch，路径自拟） | `tools.ts:199-208` |
| | `….cx`、`….cy`、`….radius` | 支持（circle，按视口坐标） | `tools.ts:194-198` |
| | `….contentColor`（缺省黑） | 支持 | `tools.ts:184` |
| `setShowWindowControlsOverlay` | `windowControlsOverlayConfig`（可选；`showCSS`、`selectedPlatform`、`themeColor` 都必填） | 未注册 | `agent/core/session.ts:177` |
| `highlightFrame`（协议标为 deprecated） | `frameId` | 支持：未知报「Invalid frame id」（有对照测试）；顶层 frame 什么也不画 | `overlay.ts:296-307, 442-454` |
| | `contentColor` | 支持 | `overlay.ts:451` |
| | `contentOutlineColor` | 支持：1px CSS outline，画在盒外 | `overlay.ts:161-162, 176-181` |
| `highlightNode`、`setInspectMode` | `highlightConfig.containerQueryContainerHighlightConfig` | 忽略 | `overlay.ts:150-174` |
| `disable` | — | 清掉上面全部常驻层 | `overlay.ts:433-438`，`tools.ts:381-386` |
| `DOM.getContainerForNode`（`pdl/DOM.pdl:775-785`） | `nodeId`、`containerName`、`physicalAxes`、`logicalAxes`、`queriesScrollState`、`queriesAnchored` | 未注册（前端 Styles 面板会调） | `agent/core/session.ts:177` |
| `DOM.getQueryingDescendantsForContainer`（`pdl/DOM.pdl:787-795`） | `nodeId` | 未注册（前端不调） | 同上 |

## 差异

以下差异都还没有实测。「我们」是 2026-11-30 读代码得出的现状；「Chrome」只写源码里能确定的部分：叠加层页面的绘制 JS（`io/`）和前端发什么（`fe/`），由 C++ 决定的标「待对照源码」，实际表现一律「<待实测>」。「容器查询：标出被查询的后代」和「并入的沙箱 iframe 里的常驻叠加层」来自 roadmap；原来笼统的「scroll-snap、隔离、铰链、刘海、框架的细节」拆成了下面各条；其余是读代码新发现的。「能否做、成本」里的行数都是估计，「推荐」是实测前的初步意见。

### 容器查询：标出被查询的后代
- Chrome：<待实测>。源码：`io/highlight_container_query.ts:20-36` 先描容器框（线宽 2），再给 `queryingDescendants` 里每个后代按 `descendantBorder` 描框（线宽 1）；哪些后代算「被查询」、框取哪个盒，由 C++ 决定，待对照源码。另要测：对非容器元素画不画
- 我们：只描容器自己，`descendantBorder` 整个忽略（`overlay/tools.ts:138-143`）。协议里含义相同的 `DOM.getQueryingDescendantsForContainer`（`pdl/DOM.pdl:787-795`）也没注册，前端不调它
- 用户可感知：入口是 Elements 面板的 container 徽章，前端两项都给（LayoutLine 色虚线，`fe/core/sdk/OverlayPersistentHighlighter.ts:246-257`）；我们只画出容器一个框。与 Chrome 的差别 <待实测>
- 能否做、成本：能（估计 100–200 行加测试）。`agent/core/style/container-query.ts` 已能为元素找容器（`findContainer`，101 行，未导出）、判断条件（`containerMatches`，318 行）：遍历样式表里的 @container 规则，取命中其选择器的后代，找各自的容器，等于本容器的就描。结果要缓存到样式表或 DOM 变化时再算，否则每帧都算（`overlay/tools.ts:355`）。不进探针
- 做错的代价：低，只影响绘制，可改回
- 推荐：做，理由：徽章入口常用，前端已给出后代的样式；同一套逻辑顺带实现 `DOM.getQueryingDescendantsForContainer`
- 处理：<待定>
- 决定：

### 容器查询：Styles 面板的容器框
- Chrome：<待实测>。源码：Styles 面板 @container 规则头的容器链接靠 `DOM.getContainerForNode` 找容器（`fe/panels/elements/StylePropertiesSection.ts:1117, 1231`）；悬停链接时以 `container-outline` 模式发 `highlightNode`，不给四个盒的颜色，开 `showInfo`，另给 `containerQueryContainerHighlightConfig.containerBorder`（虚线）（`fe/panels/elements/components/QueryContainer.ts:131`，`fe/core/sdk/OverlayModel.ts:578, 799-806`）；叠加层把它画在节点高亮里（`io/tool_highlight.ts:203-207`）
- 我们：两头都缺。`DOM.getContainerForNode` 没注册，回 -32601（`agent/core/session.ts:177`），前端对 -32601 记一条 console.error（`fe/core/protocol_client/InspectorBackend.ts:661-666, 710-711`），链接不出现；即使有，`highlightNode` 也不看 `containerQueryContainerHighlightConfig`，只画四个盒和标签（`overlay/overlay.ts:150-174`）
- 用户可感知：选中受 @container 规则影响的元素：Styles 面板里该规则头没有容器链接，每条这样的规则在前端控制台留两条错误（读代码得出）。Chrome 一侧 <待实测>
- 能否做、成本：能（估计 60–120 行）。`getContainerForNode` 的 `containerName`、`physicalAxes`、`logicalAxes` 对得上 `findContainer` 的名字和轴（我们报给前端的 `CSSContainerQuery` 就是用 `queriedAxes` 算的，`agent/domains/css/matching/rule-view.ts:116-125`）；`queriesScrollState`、`queriesAnchored` 要另看。容器框复用 `drawContainer`。这是 DOM 域的命令，不在叠加层里
- 做错的代价：低到中：找错容器，链接指向错的元素；可改回
- 推荐：做，理由：前端遇到 @container 规则就调用，现在每次都留错误。可拆出去（见进度）
- 处理：<待定>
- 决定：

### scroll-snap：margin 填充、snap area 描边与 snapport 线型
- Chrome：<待实测>。源码 `io/highlight_scroll_snap.ts`：先用 `scrollPaddingColor` 填 padding box，再以 destination-out 擦掉 snapport（104-115 行）；每个 snap area 用 `scrollMarginColor` 填 `path`、按 `snapAreaBorder` 描 `path`，再擦掉 `borderBox`（117-135 行），所以 margin 色只剩 border box 外的一圈；snapport 描边不传线型，总是实线（152-157 行）；这几处描边线宽 2（`io/highlight_common.ts:276-298`）。destination-out 会连同先画在同一画布上的其他叠加层一起擦掉。`io/debug/tool_persistent_scroll_snap.html:32` 的样例数据里 `path` 比 `borderBox` 四边各大 25px（即 border box 加 scroll-margin）；三条路径实际怎么算由 C++ 决定，待对照源码
- 我们：margin 色铺满整个「border box + scroll-margin」，不挖空（`overlay/tools.ts:170-176`）；`snapAreaBorder` 描在 border box 上（177 行）；snapport 照 `pattern` 画虚线（165 行）；scroll-padding 用两段反向子路径挖空（158-164 行），只挖自己
- 用户可感知：入口是 Elements 面板的 scroll-snap 徽章，前端给 Margin 色的 `scrollMarginColor`、虚线的 `snapAreaBorder`（`fe/core/sdk/OverlayPersistentHighlighter.ts:125-136`）；我们每个 snap 子项整块盖着 margin 色，虚线贴着子项。与 Chrome 的差别 <待实测>
- 能否做、成本：能，小（估计 10–20 行）：margin 区挖掉 border box，描边移到外框，snapport 固定实线
- 做错的代价：低
- 推荐：做，理由：徽章入口常用，改动小
- 处理：<待定>
- 决定：

### scroll-snap：对齐点
- Chrome：<待实测>。源码：`io/highlight_scroll_snap.ts:25-102, 137-150`：每个 snap area 按 `alignInline`、`alignBlock`（start、center、end）在边的中点或中心画一个蓝点（外圈半径 6、描 5px 白边，内圈半径 4、填 #4585f6；落在边上的画半圆）；对齐值由 C++ 传来
- 我们：不画（`overlay/tools.ts:145-179` 没有这部分）
- 用户可感知：<待实测>
- 能否做、成本：能，小（估计 30–50 行）：读 `scroll-snap-align` 的计算值（一值，或 block、inline 两值）
- 做错的代价：低
- 推荐：做
- 处理：<待定>
- 决定：

### scroll-snap：snapport 与 snap area 的取法
- Chrome：<待实测>。snapport 扣不扣滚动条、哪些后代算 snap area、百分比的 scroll-padding 怎么算，由 C++ 决定，待对照源码；`io/debug/tool_persistent_scroll_snap.html:32` 的样例里有 snap area 画在 snapport 之外（滚出可视区的子项也画）。另要测：对非 snap 容器画不画
- 我们：
  - snapport = padding box 减 scroll-padding（`overlay/tools.ts:151-157`）；padding box 是 border box 减边框（`agent/domains/dom/dom.ts:157-178`），滚动条占的地方算在里面
  - scroll-padding 只用 `parseFloat` 读（`overlay/tools.ts:27`），百分比当成 px
  - snap area 取 `el.querySelectorAll('*')` 中 `scroll-snap-align` 不为 none 的（166-168 行）：嵌套滚动容器自己的子项也算进来，shadow root 里的不算，`display: none` 的也画（盒为 0，带 scroll-margin 时在左上角画一小块）
  - 常驻层每帧重画（355 行），即每帧对容器的所有后代取一次计算样式，大容器上开销明显
- 用户可感知：<待实测>
- 能否做、成本：能（估计 30–60 行）：只收最近滚动容器是本元素的后代，穿透 shadow root，百分比按容器尺寸换算，扣掉滚动条；后代列表缓存起来
- 做错的代价：低
- 推荐：做
- 处理：<待定>
- 决定：

### 隔离模式
- Chrome：<待实测>。源码：`io/highlight_isolated_element.ts:33-71`：整张画布铺 `maskColor`，再 `clearRect` 挖出 (currentX, currentY, currentWidth, currentHeight)；三条 resizer 路径填 `resizerColor`；`resizerHandleColor` 在这段 JS 里没有用到。拖动：新宽高为 `Math.round(起始值 + 位移)`（`io/drag_resize_handler.ts:123-141`），以 px 发回后端（`io/tool_persistent.ts:41-48`）；松开鼠标或触发 mouseout（离开画布）即结束（`io/drag_resize_handler.ts:103-117`）。resizer 的位置大小、currentWidth 取哪个盒、后端怎么写回样式，由 C++ 决定，待对照源码
- 我们：
  - 遮罩是 border box 外接矩形四周的四块（`overlay/tools.ts:240-245`）
  - 手柄是右、下、右下三块 16px（227、246-252 行），`resizerHandleColor` 忽略
  - 拖动以 `getBoundingClientRect()` 的宽高（border box，含 transform）加位移写进内联 `width`、`height`，不取整（259-268 行）：`box-sizing: content-box` 且带 padding、border 的元素，一按下就多出 padding 加 border
  - 只在顶层窗口听 pointermove（进 iframe 就不跟，`docs/limitations.md:463` 已写），只在 pointerup 时结束，没处理 pointercancel；拖动时页面照常收到指针事件
  - 手柄是 `pointer-events: auto` 的 div，挡住其下页面的点击
- 用户可感知：前端没有入口：本 REVISION 里 `highlightIsolatedElementInOverlay`（`fe/core/sdk/OverlayPersistentHighlighter.ts:259`）只有单元测试调用，前端每次更新常驻叠加层都发一个空的 `setShowIsolatedElements`（同文件 337-346、384-391 行）。只有直接发 CDP 的脚本用得到
- 能否做、成本：能，小到中（估计 40–80 行）：尺寸口径照 Chrome 并取整，松开、离开窗口、取消都结束；几何照实测
- 做错的代价：低
- 推荐：修尺寸跳变和结束条件，几何细节推迟到 roadmap，理由：前端无入口
- 处理：<待定>
- 决定：

### 铰链
- Chrome：<待实测>。协议：`contentColor` 缺省为「a dark color」，`outlineColor` 缺省透明（`pdl/Overlay.pdl:225-233`）。绘制在 C++，待对照源码
- 我们：画一个 SVG rect（`overlay/tools.ts:330-338`）：
  - 不给 `contentColor` 就不填（`css()` 返回空串，13-14 行），与协议的缺省不同
  - 宽或高为 0 时 SVG 的 rect 不渲染，填充、描边都没有
  - 描边是 SVG 默认的 1px
  - `hingeConfig` 缺 `rect`（协议必填）也照收，下一帧 `draw()` 解构 `hinge.rect` 抛错，常驻层的重画循环就此停掉，错误作为未捕获异常落到页面里（330-331、355 行）
- 用户可感知：shell 模式的设备模式：默认列出的 Pixel 9 Pro Fold、Galaxy Z Fold 6 的展开姿态（spanned）正是宽或高为 0、只靠 `outlineColor` 显示的铰链（`fe/models/emulation/EmulatedDevices.ts:1776-1804, 1831-1859`），我们看不到折痕；Surface Duo（默认不列出）34px 宽的铰链能画出。与 Chrome 的差别 <待实测>
- 能否做、成本：能，小（估计 10–20 行）
- 做错的代价：低
- 推荐：做，理由：默认设备列表里就有，改动小
- 处理：<待定>
- 决定：

### 刘海（display cutout）
- Chrome：<待实测>。绘制在 C++，待对照源码。参数校验已有对照测试（`overlay/overlay-tools.conformance.test.ts:117-131`）
- 我们：四种形状自己画（`overlay/tools.ts:181-209`）：`circle` 只用 cx、cy、radius，不看 `rect`，cx、cy 当视口坐标；`notch` 的路径（上肩外弯、下角圆）是自拟的；缺省黑色，同协议（`pdl/Overlay.pdl:262`）
- 用户可感知：前端用不到。设备模式只在 `hostConfig.devToolsMobileSafeAreaEmulation.enabled` 时发带配置的命令（`fe/models/emulation/DeviceModeModel.ts:1012-1022, 1024-1027`），托管模式的 host config 没有这一项（`fe/core/host/InspectorFrontendHostStub.ts:386-398`），我们的入口也不改它（`packages/devtools-frontend/src/anywhere_app/anywhere_app.ts`），所以前端只发 `setShowDisplayCutout({})`。只有直接发 CDP 的脚本看得到
- 能否做、成本：能，小（估计 20–40 行，几何照实测改）
- 做错的代价：低
- 推荐：推迟到 roadmap，理由：前端无入口；实测若差别明显再顺手改
- 处理：<待定>
- 决定：

### 窗口控件叠加层（Window Controls Overlay）
- Chrome：<待实测>。源码：叠加层按平台在视口顶部画假的标题栏按钮（`io/tool_window_controls.ts:48-65`，`io/tool_window_controls.css:7-105`）：Windows 238×33、Linux 196×34，靠右，图标为 chevron、ellipsis、最小化、最大化、关闭；Mac 左边 74×40 的红黄绿三个圆点、右边 100×40；底色取 `themeColor`，图标色按对比度选。后端在绘制之外还做不做别的，待对照源码
- 我们：`Overlay.setShowWindowControlsOverlay` 没注册（`agent/domains/stubs.ts` 也没有），回 -32601「'Overlay.setShowWindowControlsOverlay' wasn't found」（`agent/core/session.ts:177`），前端记 console.error
- 用户可感知：Application > Manifest：manifest 的 `display_override` 含 `window-controls-overlay` 时出现「Emulate `Window Controls Overlay`」勾选框和平台下拉（`fe/panels/application/AppManifestView.ts:863-910, 1011-1042, 1538-1551, 1708-1723`）；勾上后，页面有同源样式表时前端改写其中 `env(titlebar-area-*)` 的回退值（`fe/core/sdk/OverlayModel.ts:562-571, 954-1006`），用到这些值的布局会变，但页面上没有按钮条
- 能否做、成本：能（估计 80–120 行）：照 `io/tool_window_controls.*` 的 DOM 和 CSS 在叠加层里画（图标是 data: PNG 做的 mask，几 KB）；不进探针
- 做错的代价：低
- 推荐：做，理由：前端有入口，现在是未注册的错误
- 处理：<待定>
- 决定：

### 框架（highlightFrame）
- Chrome：<待实测>（C++，待对照源码）。早先实测（提交 915d7b39 的说明，版本未记）：顶层 frame 什么也不画；未知 id 报「Invalid frame id」（有对照测试，`overlay/overlay-tools.conformance.test.ts:115`）。要测：带不带信息标签；对顶层 frame 调用时清不清已有的高亮；outline 的线宽和位置。叠加层 JS 一侧：有 `elementInfo` 才画标签（`io/tool_highlight.ts:185-186`），路径描边线宽 2（`io/tool_highlight.ts:151` 调 `io/highlight_common.ts:276-298`）
- 我们：给 owner 元素的 content box 填色（另三个盒透明），content outline 用 1px 的 CSS outline，画在盒外（`overlay/overlay.ts:176-181`）；不带标签（442-454 行没给 `showInfo`）；顶层 frame 什么也不画，但之前的高亮也不清（446 行只在有 owner 时画）。协议已把它标为 deprecated（`pdl/Overlay.pdl:363-374`）
- 用户可感知：入口是 Sources 面板 Page 树里悬停 frame 节点（`fe/panels/sources/NavigatorView.ts:1515-1525`，颜色为 PageHighlight.Content、ContentOutline，`fe/core/sdk/OverlayModel.ts:1074-1080`）。与 Chrome 的差别 <待实测>
- 能否做、成本：能，小（估计 10–20 行）
- 做错的代价：低
- 推荐：做，实测后对齐
- 处理：<待定>
- 决定：

### 并入的沙箱 iframe 里的常驻叠加层
- Chrome：<待实测>。要测：画不画；画在 iframe 边界之外还是被 iframe 裁掉（现有注释说 Chrome 把这种 iframe 里节点的 highlightNode 画在页面上、可越出 iframe 边，`overlay/overlay.ts:409-412`）
- 我们：
  - `elements()` 跳过属于并入 iframe 的节点 id，命令照样成功，什么也不画（`overlay/tools.ts:362-373`）
  - Overlay 域只把 enable、disable、setInspectMode、hideHighlight 扇出给 iframe 的代理（`overlay/overlay.ts:281-283`），`setShow*` 不转
  - 就算转过去，iframe 代理自己的节点 id 从 ns×2^32 起（`agent/core/nodes/nodes.ts:128-133`），`ownerOfId` 只看数值（`agent/core/frames/merged-frames.ts:64-75`），它的 `elements()` 也会把自己的节点当成别人的跳过
  - grid、flex 同样如此；overlay-grid、overlay-flex 两卡已写明这一条归本卡
- 用户可感知：页面的 `data-frame-origins` 含 `sandboxed` 时，Elements 面板里沙箱 iframe 中元素的 grid、flex、container、scroll-snap 徽章照常出现（计算样式已转给 iframe 的代理，`agent/domains/css/css.ts:90-94`），点了没有叠加层，也不报错
- 能否做、成本：能（估计 100–150 行加测试）。两条路：
  - (a) 按命名空间拆开配置，经 `mergedFrames.forSession(session).ask(ns, …)`（`agent/core/frames/merged-frames.ts:261`）交给 iframe 的代理在 iframe 里画，会被 iframe 的视口裁掉；要记住每个 iframe 上次发的列表以便清空，`elements()` 改成只跳过别的命名空间，「一个 id 错就全不改」要先问 iframe 代理校验；iframe 重载后前端会按路径重发（`fe/core/sdk/OverlayPersistentHighlighter.ts:393-441`）
  - (b) 每帧向 iframe 代理要几何，在页面上画：异步，开销大
  - 都不进探针
- 做错的代价：低到中（转发出错会连带 iframe 的其他叠加层），可改回
- 推荐：实测后定，倾向 (a)，理由：沿用现有转发机制，开销小。五种常驻层（含 grid、flex）的转发一起做
- 处理：<待定>（若 Chrome 画到 iframe 外，(a) 只能部分一致，需拍板）
- 决定：

### 共用绘制：线宽、点线、变换、页面样式
- Chrome：<待实测>。源码 `io/highlight_common.ts`：按线型描边默认线宽 1，容器框传 2，都平移 0.5px（36-52 行），dashed 为 [3,3]、dotted 为 [2,2]；`drawPath` 描边线宽 2（276-298 行）；路径由 C++ 给出，可以是任意多边形，坐标先取整（`buildPath`，71-122 行，取整在 78、82 行），变换后的元素画成什么形状待对照源码
- 我们：
  - `Shapes` 只有轴对齐的矩形，各盒都取外接矩形（`overlay/tools.ts:17-21, 42-67`），旋转、倾斜的元素画成外接矩形
  - SVG 描边默认 1px，坐标不取整、不平移半像素；dotted 当 dashed，画成「3 3」（45-57、63-66 行）
  - 形状只写表现属性（fill、stroke），页面 CSS 里针对 rect、path、line 的规则会盖过它们（45-61 行；highlightNode 的 `quad()` 用内联样式防了这一点，`overlay/overlay.ts:192-200`）
  - 只要有任一常驻层（包括铰链、刘海这种不动的），每帧都重算一遍（289-293、355 行）
- 用户可感知：<待实测>
- 能否做、成本：能，小（估计 20–40 行）：形状改用内联样式，线宽、点线、取整照 Chrome，需要时画四边形，静止时不空转。`Shapes` 与 grid、flex 共用：overlay-flex 卡的「线型与线条位置」、overlay-grid 卡的「边框、背景的范围与像素对齐」「变换与缩放」是同一处代码，宜只做一次，谁先做谁改
- 做错的代价：低
- 推荐：做
- 处理：<待定>
- 决定：

## 进度

- 下一步：
  1. 确认 Chrome 的 `Page.captureScreenshot` 带不带叠加层，定截图办法，建测试页
  2. 逐条实测，填「Chrome」栏，写成会失败的对照测试
  3. 找基准版本标签（如 `refs/tags/159.0.8154.13`）的 Chromium C++ 源码（如 `third_party/blink/renderer/core/inspector/inspector_overlay_agent.cc`、`inspector_highlight.cc`），补齐「待对照源码」
  4. 按下面的建议拆卡
- 拆卡建议（卡片偏大）：
  - overlay-container-query：容器查询两条（含 `DOM.getContainerForNode`、`DOM.getQueryingDescendantsForContainer`）
  - overlay-scroll-snap：scroll-snap 三条
  - overlay-device：铰链、刘海、窗口控件
  - overlay-merged-frames：并入沙箱 iframe 的常驻叠加层，连带 grid、flex 的转发（那两张卡已写明归这里）
  - 本卡留隔离、框架、共用绘制（共用绘制也牵涉 grid、flex 的 `Shapes`）
  - 先后按前端能否触达：有入口的（容器查询、scroll-snap、铰链、窗口控件、框架、沙箱 iframe）先做，只有直接发 CDP 才用得到的（隔离、刘海）后做；同时进行的卡最多 2 张，拆出的卡排队
- 跨卡事项：
  - overlay-grid 卡为标签类差异提了「路线 B」（在页面里跑前端构建出的 inspector_overlay 包，我们只算 C++ 那半的数据），待拍板。若采用，本卡的绘制类差异（共用绘制、scroll-snap 的填充与对齐点、窗口控件的按钮条、容器框的线宽）都随 Chrome 的绘制代码解决，只剩路径和盒子要算；拍板前本卡的绘制类改动先别做
  - overlay-grid 卡记的「顶层元素里的 grid」（叠加层被模态 dialog、popover、全屏元素盖住）对本卡所有叠加层同样成立，归属待拍板，本卡不重复记
  - `tools.ts` 三张卡都要改：overlay-flex 卡打算把 flex 拆到自己的文件；本卡实现时同样把容器查询、scroll-snap、隔离、设备类（铰链、刘海、窗口控件）各拆出去，免得互相冲突
- 卡住：无。本地没有 Chromium 的 C++ 源码，由 C++ 决定的几何都标了「待对照源码」
- 已完成：无（本轮只读代码补全卡片，未实测、未提交）
