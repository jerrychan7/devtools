# overlay-others

- 目标：隔离模式、框架高亮（`highlightFrame`）与 Chrome 一致，并统一三张叠加层卡共用的绘制代码。已拆出：overlay-container-query、overlay-scroll-snap、overlay-device、overlay-merged-frames（用户 2026-11-30）；报错类在 overlay-errors；grid、flex 在各自卡片
- 验收：`overlay/` 下 `overlay-isolation.conformance.test.ts`（新建）、`overlay-tools.conformance.test.ts`（框架、报错）、`overlay-sandboxed.conformance.test.ts`、`overlay-top-layer.conformance.test.ts` 全绿
- 状态：待最终审查
- 负责会话：overlay-others（worktree overlay-others-209dee，分支 claude/overlay-others-209dee）
- 基准版本：159.0.8154.13（前端 REVISION 3d48567）
- 开始：2026-11-30　最后更新：2026-12-01

路径缩写：`agent/` = `packages/devtools-anywhere/src/cdp-agent/`，`overlay/` = `agent/domains/overlay/`，`support/` = `packages/devtools-anywhere/test-support/`；`fe/` = `devtools-frontend.ignore/devtools-frontend/front_end/`，`io/` = `devtools-frontend.ignore/devtools-frontend/inspector_overlay/`（Chrome 叠加层页面的绘制 JS，随 Chrome 发布；路径和盒子由 Blink 的 C++ 算好传给它），`pdl/` = `devtools-frontend.ignore/devtools-frontend/third_party/blink/public/devtools_protocol/domains/`。后三者在本地前端 checkout 里，行号以 `REVISION` 3d48567555b6 为准。

## 复现与截图

截图不入库，只记生成步骤；随时可在无头 Chrome for Testing（基准版本）下重新生成。

- 测试页：隔离用 `box-sizing: content-box` 且带 padding、border 的元素和一个旋转的元素；框架用一个同源 iframe。
- 截图：同 overlay-device 卡的做法（`overlay/overlay-device.conformance.test.ts`）：命令先发 Chrome 一侧截全屏（裁剪截图里没有 Chrome 的叠加层），关掉，再发我们一侧截图，逐像素比较（`support/png-pixels.ts`）。隔离的拖动用 `Input.dispatchMouseEvent` 拖同样距离，比较元素的内联 width、height。

## 协议字段对照

按 `pdl/Overlay.pdl` 列本卡相关的命令与字段。「支持」：读了并影响绘制；「忽略」：收下不用；「未注册」：回 -32601。依据列的 `tools.ts`、`overlay.ts` 都在 `overlay/` 下。

| 命令 | 字段 | 我们 | 依据 |
|---|---|---|---|
| `setShowIsolatedElements` | `isolatedElementHighlightConfigs[].nodeId` | 支持：未知 id 报错、一个错就不改；并入沙箱 iframe 的 id 交给其代理（overlay-merged-frames 卡） | `tools.ts` 的 `set` |
| | `isolationModeHighlightConfig.resizerColor`、`maskColor` | 支持 | `highlights/isolated.ts` |
| | `….resizerHandleColor` | 忽略（Chrome 叠加层的 JS 也没用到） | `highlights/isolated.ts` |
| `highlightFrame`（协议标为 deprecated） | `frameId` | 支持：未知报「Invalid frame id」；顶层 frame 清掉已有高亮；带信息标签（有对照测试） | `overlay.ts` 的 `frameOwner`、`highlightFrame` |
| | `contentColor` | 支持 | `overlay.ts` 的 `highlightFrame` |
| | `contentOutlineColor` | 支持：Chrome 的绘制代码画，2px 骑在 content 边上 | `highlights/frame.ts` |

## 差异

容器查询、scroll-snap、刘海、并入沙箱 iframe 的差异已拆到各自卡片并已完成；本卡的「复现与截图」「协议字段对照」只留隔离、框架、共用绘制相关的。

「容器查询：Styles 面板的容器框」「铰链」「窗口控件叠加层」三条已由 overlay-errors 卡修完（2026-11-30，卡已删）：报错和停摆都已消除；剩下的绘制：WCO 标题栏记在 roadmap「Window controls overlay」；`highlightNode` 的容器虚线框已由 overlay-container-query 卡做完。

### Overlay 未 enable 时的工具命令
- Chrome：159.0.8154.13 实测：未 `Overlay.enable` 时 `setShowWindowControlsOverlay` 报「Overlay must be enabled before a tool can be shown」。源码：`third_party/blink/renderer/core/inspector/inspector_overlay_agent.cc` 的 `SetInspectTool`（1890 行起）返回 `InvalidRequest`（-32600）；`highlightNode`、`highlightRect`、`highlightQuad`、`setInspectMode` 等经它的命令应同样报错，待实测
- 我们：Overlay 域不记 enable 状态（`overlay.ts` 的 `enable: () => {}`），这些命令未 enable 也照常执行
- 用户可感知：前端总是先 enable，看不到；只有直接发 CDP 的脚本会发现我们不报错
- 能否做、成本：能，小（记 enabled 标志，经 `SetInspectTool` 的命令先查；估计 10–20 行，加对照测试）
- 做错的代价：低，可改回；若前端有命令在 enable 之前发，会引入新报错，先实测
- 推荐：做，理由：协议语义对齐，成本小
- 实测（2026-11-30）：highlightNode、highlightRect、highlightQuad、highlightFrame 未 enable 报该错（-32600）；setInspectMode、各 setShow*、setShowHinge、hideHighlight 不报
- 处理：已做（02f8c8c7）：Overlay 域记 enable 状态，四条命令未 enable 报 -32600
- 更新（2026-12-01，review-frames-drawing 卡）：顶层 frame 的 highlightFrame 未 enable 时 Chrome 返回成功（`inspector_overlay_agent.cc:1206-1209` 只重选工具，不查 enable），我们原先报 -32600；已改为只对有 owner 的 frame 查 enable，CHANGELOG 措辞同步。
- 决定：按推荐做（可逆、低成本）

（原为读码结论，以下各条已逐条实测并处理，见各条「处理」。）原文：以下差异都还没有实测。「我们」是 2026-11-30 读代码得出的现状；「Chrome」只写源码里能确定的部分：叠加层页面的绘制 JS（`io/`）和前端发什么（`fe/`），由 C++ 决定的标「待对照源码」，实际表现一律「<待实测>」。「容器查询：标出被查询的后代」和「并入的沙箱 iframe 里的常驻叠加层」来自 roadmap；原来笼统的「scroll-snap、隔离、铰链、刘海、框架的细节」拆成了下面各条；其余是读代码新发现的。「能否做、成本」里的行数都是估计，「推荐」是实测前的初步意见。

### 隔离模式
- Chrome（实测，无头 Chrome for Testing 159.0.8154.13，2026-11-30；源码 `inspector_highlight.cc:2878-2941` 的 BuildIsolatedElementInfo、`inspect_tools.cc:480-582`）：
  - 数据：currentX/Y 为变换后 content box 的左上角（p1，不取整）；currentWidth/Height 取 computed width、height；三个 resizer 各 20px，是 content box 局部坐标的矩形（右：contentRight..+20 × content 高；下：content 宽 × contentBottom..+20；角 20×20），随 transform 变成四边形；highlightIndex 为数组下标。挖空是 clearRect(currentX, currentY, currentWidth, currentHeight)：border-box 元素挖空大过 content 区，手柄落在挖空里；旋转元素挖空是未旋转大小的轴对齐矩形，手柄随元素旋转
  - 拖动：叠加层算 `Math.round(computed + trunc(当前 clientX) − round(起点 clientX))`，以 px 发回；Blink 写成内联 `!important`，宽手柄只改 width、高手柄只改 height、角两个都改；不跳变；负值被忽略（样式不变）；窗口 mouseout 或任何键的 mouseup 结束；从按下到松开页面收不到指针事件，点遮罩、挖空照常
  - 多个：遮罩叠深；Chrome 按哈希顺序画，后画的 clearRect 清掉别的遮罩（不可预测，不对齐）
  - 层次：遮罩在 grid 等常驻层、highlightNode 之上
- 原「Chrome」栏（读码）：源码：`io/highlight_isolated_element.ts:33-71`：整张画布铺 `maskColor`，再 `clearRect` 挖出 (currentX, currentY, currentWidth, currentHeight)；三条 resizer 路径填 `resizerColor`；`resizerHandleColor` 在这段 JS 里没有用到。拖动：新宽高为 `Math.round(起始值 + 位移)`（`io/drag_resize_handler.ts:123-141`），以 px 发回后端（`io/tool_persistent.ts:41-48`）；松开鼠标或触发 mouseout（离开画布）即结束（`io/drag_resize_handler.ts:103-117`）。resizer 的位置大小、currentWidth 取哪个盒、后端怎么写回样式，由 C++ 决定，待对照源码。headless Chrome for Testing 159.0.8154.13 实测（overlay-top-layer 卡，2026-11-30）：拖手柄把尺寸写成 important（`width: 70px !important`）；我们写的不带 `!important`，overlay-top-layer 的对照测试（`overlay-top-layer.conformance.test.ts`）暂时两种都接受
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
  - 「我们」的行号已过时：当时为 `tools.ts` 的 `isolate`、`dragHandle`、`IsolatedBox`；手柄改尺寸经 `resize` 回调（自己的元素直接写内联样式，并入 iframe 的元素经其代理，`merged.ts` 的 `resizeIsolated`）；按在手柄 div 上时 `setPointerCapture`，之后的 pointermove 归它（不这样的话，手柄在并入 iframe 上方时按下后的移动全进了 iframe，实测）
- 处理：已做（efda42b1、c77a6396、e0d8fba6、d5aaab65）：交给 inspector_overlay 包的 drawIsolatedElementHighlight 画（`highlights/isolated.ts`），拖动由包的 DragResizeHandler 判断与计算（`isolation-input.ts` 转发鼠标），`InspectorOverlayHost.send` 写内联 `!important`；常驻层的 RANK 调到 highlightNode 之上；对照测试 `overlay-isolation.conformance.test.ts`。页面做不到的（手柄上方须有我们的元素显示光标、页面先于我们的捕获监听器仍收到事件）写进 limitations；复审返工（8edcb1a4、7b181f97、3fda4c41、f746f3d3）：无盒元素（inline 非替换、内部 SVG）不画，内容盒扣滚动条，非 px 尺寸不写宽高，拖动保住 pointer capture（lostpointercapture 兜底结束），只在列表变化时重装包；元素暂时无盒时旧手柄仍接管鼠标（Chrome 的包按 highlightIndex 保留路径，同样如此）；scrollbar-gutter: stable 的槽也扣、1px 以内的差视为取整（7e5b72d8）
- 更新（2026-12-01，review-frames-drawing 卡）：触摸按在手柄上不再开始拖动（Chrome 的叠加层只听 mouse 事件，触摸拖动不产生 mouse 事件；笔会产生，照旧能拖），原先拖动状态卡住、下次点按把元素改到点按处；监听改走浏览器原生 addEventListener（页面包装看不到）。
- 决定：按推荐做（可逆、低成本）

### 我们的 Input 域在叠加层手柄上
- Chrome：`Input.dispatchMouseEvent` 是真实输入，按在隔离手柄上就拖动它（实测，并入沙箱 iframe 里的元素，159.0.8154.13）
- 我们：`domains/input/input.ts` 的命中测试跳过我们自己的元素（`closestOwn`），落到其下的页面元素；在并入 iframe 上方时事件转进 iframe，手柄拖不动。顶层页面上碰巧能拖（窗口捕获阶段按坐标找手柄）
- 用户可感知：只有直接发 CDP 拖隔离手柄的脚本（前端无隔离入口）
- 能否做、成本：能，小：命中测试遇到我们开放点击的手柄时交给它
- 做错的代价：低
- 推荐：随隔离模式一起做
- 处理：已做（e0d8fba6）：`input.ts` 在命中测试前先交给叠加层，包取消的不再发给页面
- 决定：按推荐做（可逆、低成本）

### 框架（highlightFrame）
- Chrome（实测 159.0.8154.13，源码 `inspector_overlay_agent.cc:1196-1219`）：`show_info = true`，只设 content、content_outline；走 NodeHighlightTool → drawHighlight（content 路径填色、描边 2px 骑在边上，带 elementInfo 标签，如「iframe#f 230×130」加无障碍段）；对顶层 frame 调用清掉已有高亮（`PickTheRightTool`）；未 enable 报「Overlay must be enabled before a tool can be shown」（-32600）
- 原「Chrome」栏：早先实测（提交 915d7b39 的说明，版本未记）：顶层 frame 什么也不画；未知 id 报「Invalid frame id」（有对照测试，`overlay/overlay-tools.conformance.test.ts:115`）。要测：带不带信息标签；对顶层 frame 调用时清不清已有的高亮；outline 的线宽和位置。叠加层 JS 一侧：有 `elementInfo` 才画标签（`io/tool_highlight.ts:185-186`），路径描边线宽 2（`io/tool_highlight.ts:151` 调 `io/highlight_common.ts:276-298`）
- 我们：给 owner 元素的 content box 填色（另三个盒透明），content outline 用 1px 的 CSS outline，画在盒外（`overlay/overlay.ts` 的 `Highlighter.paint`）；不带标签（493-505 行没给 `showInfo`）；顶层 frame 什么也不画，但之前的高亮也不清（497 行只在有 owner 时画）。协议已把它标为 deprecated（`pdl/Overlay.pdl:363-374`）
- 用户可感知：入口是 Sources 面板 Page 树里悬停 frame 节点（`fe/panels/sources/NavigatorView.ts:1515-1525`，颜色为 PageHighlight.Content、ContentOutline，`fe/core/sdk/OverlayModel.ts:1074-1080`）。与 Chrome 的差别：见上面「Chrome」栏
- 能否做、成本：能，小（估计 10–20 行）
- 做错的代价：低
- 推荐：做，实测后对齐
- 处理：已做（c799bb68、9598ae0d、096f9b49）：交给包的 drawHighlight 画（`highlights/frame.ts`），带 elementInfo（无障碍名称、角色取自 accessibility.js），顶层 frame 时清掉已有高亮；复审返工（6ca27f47）：标签尺寸取 getBoundingClientRect（字符串，含变换、小数）；layoutObjectName 不给、XHTML 的 tagName 不转小写：不对齐，叠加层只用前者判断 grid/flex 图标，iframe 都不是，后者只在 XHTML 大小写不同的标签上有别，不影响绘制
- 决定：按推荐做（可逆、低成本）

### highlightNode 的空配置
- Chrome：`highlightNode` 给 `highlightConfig: {}` 时什么也不画（overlay-device 会话实测，基准版本，2026-11-30）
- 我们：同样的命令在 600×400 视口里画出约 11.5 万像素（600×192），未细查画的是什么
- 用户可感知：前端总给颜色，看不到；只有直接发 CDP 的脚本会遇到
- 能否做、成本：能，估计小
- 做错的代价：低
- 推荐：做，照 Chrome 只画给了颜色的部分
- 处理：已做（5b21b277）：没给颜色的盒子透明
- 决定：按推荐做（可逆、低成本）

### setInspectMode 缺 highlightConfig
- Chrome：`setInspectMode` 不给 `highlightConfig`（含 `mode: 'none'`）时报「Internal error: highlight configuration parameter is missing」（overlay-device 会话实测，2026-11-30）
- 我们：按空配置照做，返回成功（`overlay.ts` 的 `setInspectMode`）
- 用户可感知：前端总给配置，看不到
- 能否做、成本：能，小；错误码待实测
- 做错的代价：低
- 推荐：做
- 处理：已做（02f8c8c7）
- 决定：按推荐做（可逆、低成本）

### highlightQuad 缺 quad
- Chrome：按反序列化错误报 -32602「mandatory field missing」（读源码，overlay-device 复审，2026-11-30）
- 我们：`params.quad.length` 抛 TypeError（`overlay.ts` 的 `highlightQuad`），原来就在 `areaQuad` 里崩
- 用户可感知：前端总给 quad，看不到
- 能否做、成本：能，小（可用 `overlay/params.ts` 的 `deserialize`）
- 做错的代价：低
- 推荐：做
- 处理：已做（02f8c8c7）：`params.ts` 的 `mandatory`
- 决定：按推荐做（可逆、低成本）

### 共用绘制：线宽、点线、变换、页面样式
- 实测（2026-11-30）：页面 CSS（`rect,path,svg,canvas{…!important}`、`iframe{display:none!important}`）改不到任何叠加层（grid、highlightNode、旋转 quad、隔离，差集 0）；`Shapes` 只剩隔离模式在用，隔离改由绘制层画后整个删掉，线宽、点线、变换随 Chrome 的绘制代码。静止时 tools.ts 每帧都重算（2 秒 119 次，共约 24.5ms），见下面「决定」
- 原「Chrome」栏：源码 `io/highlight_common.ts`：按线型描边默认线宽 1，容器框传 2，都平移 0.5px（36-52 行），dashed 为 [3,3]、dotted 为 [2,2]；`drawPath` 描边线宽 2（276-298 行）；路径由 C++ 给出，可以是任意多边形，坐标先取整（`buildPath`，71-122 行，取整在 78、82 行），变换后的元素画成什么形状待对照源码
- 我们：
  - `Shapes` 只有轴对齐的矩形，各盒都取外接矩形（`overlay/tools.ts` 的 `bounds`、`Shapes`），旋转、倾斜的元素画成外接矩形
  - SVG 描边默认 1px，坐标不取整、不平移半像素；dotted 当 dashed，画成「3 3」（45-57、63-66 行）
  - 形状只写表现属性（fill、stroke），页面 CSS 里针对 rect、path、line 的规则会盖过它们（39-61 行；highlightNode 的 `quad()` 用内联样式防了这一点，`overlay/overlay.ts` 的 `Highlighter.quad`）
  - 只要有任一常驻层，每帧都重算一遍（铰链、刘海已交给绘制层，overlay-device 卡）
- 用户可感知：页面样式改不到；静止时每帧约 0.2ms
- 能否做、成本：能，小（估计 20–40 行）：形状改用内联样式，线宽、点线、取整照 Chrome，需要时画四边形，静止时不空转。`Shapes` 与 grid、flex 共用：overlay-flex 卡的「线型与线条位置」、overlay-grid 卡的「边框、背景的范围与像素对齐」「变换与缩放」是同一处代码，宜只做一次，谁先做谁改
- 做错的代价：低
- 推荐：做
- 处理：已做：`Shapes` 随隔离模式改由绘制层画而删除（e0d8fba6），线宽、点线、变换随 Chrome 的绘制代码；页面样式实测改不到；静止时每帧重算写进 limitations（8e73b2e8）
- 决定：按推荐做（可逆、低成本）

### 共用绘制：高设备像素比下描边落在半像素网格
- 实测（2026-11-30）：卡片的怀疑不成立：绘制 iframe 的 canvas 按 DPR 放大（DSF 2/3/4 下 1200×800 等）。真实 DSF（`--force-device-scale-factor=2`）下与 Chrome 逐像素相同。只在仿真 DSF（`Emulation.setDeviceMetricsOverride`/`setViewport`）下 Chrome 的线是 1 个设备像素、我们是 1 个 CSS 像素：Chrome 给叠加层的 deviceScaleFactor 取 `WindowToViewportScale()`（`inspector_overlay_agent.cc:1532-1539,1628`），不是仿真的 DSF；页面里 `devicePixelRatio` 分不出仿真与真实
- 原「我们」：scroll-snap 取整调查（2026-11-30）时顺带看到：4 倍设备像素比下，我们的叠加层描边似乎只落在半像素网格上，疑似绘制画布没按设备像素比缩放。未测实
- 用户可感知：只在仿真 DPR（设备模式）下线比 Chrome 粗
- 能否做、成本：做不到（页面分不出仿真与真实 DPR）
- 做错的代价：—
- 推荐：先在 2、3、4 倍设备像素比下与 Chrome 截图对比确认
- 处理：不改：怀疑不成立；仿真 DSF 下的差异页面分不出，写进 limitations（8e73b2e8）
- 决定：不改，写进 limitations

### 隔离的挖空擦掉 highlightNode 高亮
- Chrome：高亮和常驻层画在同一张画布上，隔离挖空用 clearRect，洞里的 highlightNode 高亮也被擦掉（隔离子代理实测，159.0.8154.13）
- 我们：两个 iframe，洞里的高亮还在
- 用户可感知：只在隔离模式与悬停高亮同时出现时（前端无隔离入口）
- 能否做、成本：能，小到中（高亮层按挖空矩形裁掉，或把高亮也交给同一画布）
- 做错的代价：低
- 推荐：做
- 处理：已做（7aa47ed8 的测试、4c398d4e）：常驻层把挖空做成 evenodd clip-path 裁剪高亮层；多个洞重叠时不处理（Chrome 按哈希顺序，不可预测）
- 决定：按推荐做

### 常驻 set* 命令清掉 highlightNode 高亮
- Chrome：highlightNode 之后再收到常驻的 set* 命令（实测 setShowFlexOverlays），高亮被清掉（`PickTheRightTool`）
- 我们：不清
- 用户可感知：Elements 面板悬停时点徽章，Chrome 的悬停高亮消失，我们的还在，直到下次悬停
- 能否做、成本：能，小；各 set* 命令是否都如此先实测
- 做错的代价：低
- 推荐：做
- 处理：已做（f63b0b86 的测试、e942c8d9）：实测 grid、flex、scroll-snap、容器查询、隔离五个 set* 成功时（空列表也）清掉高亮，参数错不清；Hinge、DisplayCutout、ViewportSizeOnResize 不清（`PickTheRightTool`）；等待并入 iframe 校验期间后到的 highlightNode、窗口控件保留，照 Chrome 按顺序（c794a0c2）；highlightFrame 收到即替换高亮，等无障碍数据期间后到的 set* 照 Chrome 清掉它（ad434d9f）
- 决定：按推荐做

### 设备像素比不为 1 时隔离挖空的位置
- Chrome（实测 159.0.8154.13）：手柄仍为 20 CSS 像素；挖空偏离元素：真实 DSF 2 下在两倍位置，仿真 DSF 2 下位置与大小减半
- 我们：挖空在 content box 上
- 能否做、成本：做不到：页面分不出真实与仿真比例，两者又各不相同
- 处理：写进 limitations（60b7db7e）
- 决定：写进 limitations

## 进度

- 下一步：用户最终审查；主会话合入 dev/0.6.0
- 检查：测试锁下 overlay 全部对照测试、input、dom-css-edges 共 199 个全绿；`pnpm run typecheck`、`pnpm run lint` 通过；探针未改动
- 原下一步：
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
- 卡住：无
- 已完成：认领（54093f87）；实测（0d7264ff）；limitations（8e73b2e8）；highlightFrame 与报错（c799bb68–096f9b49）；隔离模式（efda42b1–d5aaab65、faad5808）；高亮的两处修复（f63b0b86–4c398d4e）；卡片（afa07116、6097d309）；CHANGELOG（fd003e1e）；复审（正确性与生命周期、对照 Chrome 与测试、文档与提交信息）及返工（24322edf–c794a0c2、71934c9d、1c470b3b–ad434d9f），复审到无问题
- 内容去处：limitations（仿真 DPR、每帧重算、隔离手柄上的边界事件、frame 标签的无障碍一节）；CHANGELOG 三条；roadmap 删去隔离一句；范围外问题见 overlay-debug-borders、input-pointer-leave 两卡
