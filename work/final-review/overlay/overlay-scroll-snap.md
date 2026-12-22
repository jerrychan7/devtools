# overlay-scroll-snap

- 目标：scroll-snap 常驻叠加层（`setShowScrollSnapOverlays`）与 Chrome 一致
- 验收：新建 `overlay-scroll-snap.conformance.test.ts` 全绿
- 状态：待最终审查
- 负责会话：overlay-scroll-snap（local 会话，worktree overlay-scroll-snap-97ca06）
- 基准版本：159.0.8154.13（前端 REVISION 3d48567）
- 开始：2026-11-30　最后更新：2026-11-30

由 overlay-others 拆出（用户 2026-11-30）。测试页、截图办法与协议字段对照由 overlay-others 卡抄来（见下）。绘制采用路线 B（用户 2026-11-30）：由 overlay-drawing 卡把 Chrome 的 inspector_overlay 包接进页面，本卡只算几何数据交给它画；绘制类改动等 overlay-drawing 完成再做。

路径缩写：`agent/` = `packages/devtools-anywhere/src/cdp-agent/`，`overlay/` = `agent/domains/overlay/`，`support/` = `packages/devtools-anywhere/test-support/`；`fe/` = `devtools-frontend.ignore/devtools-frontend/front_end/`，`io/` = `devtools-frontend.ignore/devtools-frontend/inspector_overlay/`（Chrome 叠加层页面的绘制 JS，随 Chrome 发布；路径和盒子由 Blink 的 C++ 算好传给它），`pdl/` = `devtools-frontend.ignore/devtools-frontend/third_party/blink/public/devtools_protocol/domains/`。后三者在本地前端 checkout 里，行号以 `REVISION` 3d48567555b6 为准。

## 复现与截图

截图不入库。测试页是对照测试 `overlay/overlay-scroll-snap.conformance.test.ts` 的 `PAGE`（由 overlay-others 的设计扩充）：`scroll-snap-type: both mandatory` 的容器，`scroll-padding` 用 px 和 %；子项带 `scroll-margin`，`scroll-snap-align` 取 start、center、end 和两值写法；另有 `display: none` 的子项、嵌套滚动容器（不吸附的、吸附的）的子项、shadow root 里的子项、滚出可视区的子项、包含块在容器外的 absolute 与 fixed 子项；RTL、旋转、竖排的容器；没有 snap area 的、不滚动的、不吸附的容器；根元素另测。

- Chrome 一侧：对照框架（`support/conformance.ts` 的 `launch`、`openPage`）发前端实际会发的配置（`fe/core/sdk/OverlayPersistentHighlighter.ts:125-136`），颜色换成不透明的；像素用全页截图（裁剪截图不含 Chrome 的叠加层）。Chrome 没有给出本叠加层数据的测试方法。
- 我们一侧：同一页面发同样命令，截图；两侧轮流开关；像素比较用 `support/png-pixels.ts`。
- Puppeteer 默认以 `--hide-scrollbars` 启动 Chrome；本卡的对照测试去掉这个参数（`launch` 的 `ignoreDefaultArgs`），两侧都显示滚动条。

## 协议字段对照

| 命令 | 字段 | 我们（开工时） | 依据 |
|---|---|---|---|
| `setShowScrollSnapOverlays` | `scrollSnapHighlightConfigs[].nodeId` | 支持：未知 id 报错；先解析全部 id，一个错就不改；非元素跳过；并入沙箱 iframe 的 id 跳过 | `overlay/tools.ts` |
| | `scrollSnapContainerHighlightConfig.snapportBorder` | 支持，且照 `pattern` 画虚线（Chrome 的 JS 固定实线） | `overlay/tools.ts` |
| | `….snapAreaBorder` | 支持，描在 border box 上 | `overlay/tools.ts` |
| | `….scrollMarginColor` | 支持，铺满 border box 加 scroll-margin | `overlay/tools.ts` |
| | `….scrollPaddingColor` | 支持 | `overlay/tools.ts` |

## 实测结果（无头 Chrome for Testing 159.0.8154.13，对照 Chromium `refs/tags/159.0.8154.13`）

- 源码：`third_party/blink/renderer/core/inspector/inspector_highlight.cc` 的 `BuildSnapContainerInfo`（2699 行起）：容器是根元素时取 LayoutView，否则取元素的 LayoutBox；没有 ScrollableArea（不是滚动容器）或没有 SnapContainerData 就不画。`snapport` 是 SnapContainerData 的 rect 经 `LocalToAbsoluteQuad`；`paddingBox` 是 `PhysicalPaddingBoxRect`（`layout_box.h` 280 行、`layout_box.cc` 3749 行的 `PhysicalContractedBoxRect`：去边框再去 fragment 的滚动条条带，含 gutter，即 client 盒）；每个 snap area 的 `path` 是 area 的 rect 减去滚动位置再映射，`borderBox` 是 area 自己的 border box quad；areas 按 rect 原点排序（先 y 后 x）；`alignBlock` 在吸附轴为 y、both 时给，`alignInline` 在 x、both 时给（`BuildSnapAlignment`，728 行）。`snapportBorder`、`snapAreaBorder` 缺省时不写（`AppendLineStyleConfig`，448 行），`scrollMarginColor`、`scrollPaddingColor` 总写（缺省透明）。
- `third_party/blink/renderer/core/page/scrolling/snap_coordinator.cc`：`scroll-snap-type: none` 不建数据；snapport = `OverflowClipRect`（`layout_box.cc` 2254 行：border box 去边框，滚动容器再 `ExcludeScrollbars(..., kExcludeScrollbarGutter)`，即只扣实际存在的滚动条，不扣 scrollbar-gutter 留出的空槽）减 scroll-padding，百分比按 snapport 的对应边长（宽对左右、高对上下）；area 的 rect = 所有 fragment 在容器坐标里（不计滚动）的外接矩形按 LayoutUnit（1/64 像素）向外取整（`EnclosingRect`，不是取整像素）再加 scroll-margin；对齐值换成物理方向：横排时 inline→x、block→y，竖排对调，容器 RTL（竖排时 vertical-rl）翻转 start/end，area 比容器 border box 大时按 area 自己的书写模式翻转（`GetPhysicalAlignment`）；吸附轴是逻辑值（block、inline）时按容器书写模式换成 x、y。
- 实测（逐项，见对照测试）：
  - 没有 snap area 的容器什么都不画（连 scroll-padding 也不画）；`overflow: visible`、`clip` 不画；`scroll-snap-type: none` 不画；body 不画。
  - snap area 是包含块链上最近的滚动容器为本容器的元素：不吸附的内层滚动容器里的子项不归外层（外层因此可能不画）；吸附轴不同的内层也不把剩下的轴交给外层；absolute 子项的包含块在容器外时不归本容器，fixed 子项归根；shadow tree 里的算；`display: none` 的不算；`scroll-snap-align: none` 的不算。
  - 根元素：snapport 是视口减根的 scroll-padding（不管 html 的边框、内边距），padding 区是视口减去视口的滚动条（显示经典滚动条实测：纵向溢出时右缘在 clientWidth，纵横都溢出时下缘也在 clientHeight，html 带边框也一样）；body 的 `overflow: hidden` 传给视口时视口没有滚动条，什么都不扣（client 盒等于视口）；fixed 子项算根的 area。
  - 旋转的 area：`path` 是旋转后外接矩形加 margin，`borderBox` 是旋转的四边形。旋转的容器：整体随容器旋转。
  - 配置：缺 `snapAreaBorder` 时只画出 scroll-padding（Chrome 的 JS 读 `snapAreaBorder.color` 抛错）；缺 `snapportBorder` 时画到 snap area 为止，没有 snapport 线与对齐点；`snapportBorder` 的 `pattern` 不起作用（实线）；全透明的 `snapAreaBorder` 照常画（没有被省掉）；缺两种颜色时不填。
  - 滚动条（显示滚动条实测）：12px 自定义与默认 15px 的经典滚动条，snapport 都扣掉，RTL 时扣在左侧；`scrollbar-gutter: stable`、`stable both-edges` 在没有滚动条时 snapport 不扣空槽，padding 区却在槽内（与上面源码一致）。竖排（vertical-rl、vertical-lr，含竖排 RTL）的 `overflow: scroll`、溢出的 `stable both-edges` 与 `stable`、不溢出的 `stable both-edges`：snapport 与 padding 区都与 Chrome 一致（复审后补测，cb2289c4）。
  - 小数尺寸：client 盒的宽高取整，它比 padding 盒少的不足 1 像素不是滚动条；padding 区边缘按 padding 盒的小数位置（`scrollbar-width: none`、不溢出的 `auto`、带滚动条、`stable both-edges`、2.4px 边框均实测）。改前误扣亚像素，已改（8970ffbf）。
  - 视口的滚动条盖在一切页面内容（含 top layer）之上：与视口同宽、自己滚动的 body，Chrome 的叠加层画到滚动条上，我们的被挡住；页面 JS 做不到，写进 limitations（8207557c）。
  - 行内的 span、`display: contents`、SVG 内部元素（`<rect>`）不算 area；行内的 img、`<svg>` 根算（与容器查询卡的 LayoutBox 判断一致）。
  - 全透明线型：只有 rgba(0,0,0,0)（alpha 按 8 位截断，0.001 也算）被省掉；带色的透明（rgba(0,0,255,0)）照常画。
  - 绘制顺序（`inspect_tools.cc` 的 `PersistentTool::Draw`，492 行）：grid、flex、scroll snap、容器查询、隔离；scroll snap 的 destination-out 会擦掉先画的 grid、flex。

## 差异

### scroll-snap：margin 填充、snap area 描边与 snapport 线型
- Chrome：见「实测结果」。源码 `io/highlight_scroll_snap.ts`：先用 `scrollPaddingColor` 填 padding box，再以 destination-out 擦掉 snapport（104-115 行）；每个 snap area 用 `scrollMarginColor` 填 `path`、按 `snapAreaBorder` 描 `path`，再擦掉 `borderBox`（117-135 行），所以 margin 色只剩 border box 外的一圈；snapport 描边不传线型，总是实线（152-157 行）；这几处描边线宽 2（`io/highlight_common.ts:276-298`）。destination-out 会连同先画在同一画布上的其他叠加层一起擦掉。`io/debug/tool_persistent_scroll_snap.html:32` 的样例数据里 `path` 比 `borderBox` 四边各大 25px（即 border box 加 scroll-margin）；三条路径实际怎么算由 C++ 决定，待对照源码
- 我们：margin 色铺满整个「border box + scroll-margin」，不挖空（`overlay/tools.ts:111-117`）；`snapAreaBorder` 描在 border box 上（118 行）；snapport 照 `pattern` 画虚线（106 行）；scroll-padding 用两段反向子路径挖空（99-105 行），只挖自己
- 用户可感知：入口是 Elements 面板的 scroll-snap 徽章，前端给 Margin 色的 `scrollMarginColor`、虚线的 `snapAreaBorder`（`fe/core/sdk/OverlayPersistentHighlighter.ts:125-136`）；我们每个 snap 子项整块盖着 margin 色，虚线贴着子项。与 Chrome 的差别见「实测结果」
- 能否做、成本：能，小（估计 10–20 行）：margin 区挖掉 border box，描边移到外框，snapport 固定实线
- 做错的代价：低
- 推荐：做，理由：徽章入口常用，改动小
- 处理：已按推荐（随路线 B 由 Chrome 的绘制代码画）
- 决定：做了（66763e9b）：margin 区挖掉 border box、snapport 实线、虚线描在外框，都随 `drawScrollSnapHighlight` 一致；对照测试 eca861f9。

### scroll-snap：对齐点
- Chrome：见「实测结果」。源码：`io/highlight_scroll_snap.ts:25-102, 137-150`：每个 snap area 按 `alignInline`、`alignBlock`（start、center、end）在边的中点或中心画一个蓝点（外圈半径 6、描 5px 白边，内圈半径 4、填 #4585f6；落在边上的画半圆）；对齐值由 C++ 传来
- 我们：不画（`overlay/tools.ts:86-120` 没有这部分）
- 用户可感知：Elements 面板 scroll-snap 徽章画出的叠加层
- 能否做、成本：能，小（估计 30–50 行）：读 `scroll-snap-align` 的计算值（一值，或 block、inline 两值）
- 做错的代价：低
- 推荐：做
- 处理：已按推荐
- 决定：做了（66763e9b、203a7fce）：对齐值按 `GetPhysicalAlignment` 换成物理方向，只给吸附轴上的；竖排容器的物理轴不换算（复审发现，203a7fce）。

### scroll-snap：snapport 与 snap area 的取法
- Chrome：见「实测结果」。snapport 扣不扣滚动条、哪些后代算 snap area、百分比的 scroll-padding 怎么算，由 C++ 决定，待对照源码；`io/debug/tool_persistent_scroll_snap.html:32` 的样例里有 snap area 画在 snapport 之外（滚出可视区的子项也画）。另要测：对非 snap 容器画不画
- 我们：
  - snapport = padding box 减 scroll-padding（`overlay/tools.ts:92-98`）；padding box 是 border box 减边框（`agent/domains/dom/dom.ts:157-178`），滚动条占的地方算在里面
  - scroll-padding 只用 `parseFloat` 读（`overlay/tools.ts:30`），百分比当成 px
  - snap area 取 `el.querySelectorAll('*')` 中 `scroll-snap-align` 不为 none 的（166-168 行）：嵌套滚动容器自己的子项也算进来，shadow root 里的不算，`display: none` 的也画（盒为 0，带 scroll-margin 时在左上角画一小块）
  - 常驻层每帧重画（355 行），即每帧对容器的所有后代取一次计算样式，大容器上开销明显
- 用户可感知：Elements 面板 scroll-snap 徽章画出的叠加层
- 能否做、成本：能（估计 30–60 行）：只收最近滚动容器是本元素的后代，穿透 shadow root，百分比按容器尺寸换算，扣掉滚动条；后代列表缓存起来
- 做错的代价：低
- 推荐：做
- 处理：已按推荐
- 决定：做了（66763e9b）：只画会吸附、有 snap area 的滚动容器；snapport 只扣实际存在的滚动条、不扣空 gutter，padding 区取 client 盒（显示滚动条实测并对照源码，ee0d1d57、6bd4de48；复审后补测竖排、小数尺寸与根的视口滚动条，cb2289c4、8970ffbf）、百分比与 calc 按滚动视口算；area 按包含块链找最近滚动容器，穿透 shadow tree；area 列表留 1 秒（与容器查询叠加层同法），记进 roadmap「Remaining gaps of the persistent overlays」（591d8cc0）。4000 个元素、200 个 area 的容器开着叠加层仍稳定 60 帧。


### scroll-snap：小数位置的 area 框差亚像素（原记为 RTL）
- Chrome：area 的框不取整像素，保留 LayoutUnit（1/64 像素）的小数。源码（`refs/tags/159.0.8154.13`）：`snap_coordinator.cc:336-366` 以 `kIgnoreScrollOffset` 把 area 的 quad 映射到容器，取外接矩形再 `PhysicalRect::EnclosingRect`；`core/layout/geometry/physical_rect.h:175-181` 的 `EnclosingRect` 用 `LayoutUnit::FromFloatFloor/FromFloatCeil`，即按 1/64 像素向外取整；`layout_object.cc:4356-4369` 在 `kIgnoreScrollOffset` 下加的是 `ScrollOrigin`，它在 `paint_layer_scrollable_area.cc:955-959` 由溢出区原点 `ToFlooredPoint` 得来，是整数，不改变小数；`inspector_highlight.cc:2746-2747` 再减 `ScrollPosition`（滚动原点加偏移）。所以 scroll origin 对小数位没有影响，area 边缘就在它 border box 的小数位置（加 scroll-margin）。实测（无头 159.0.8154.13，4 倍设备像素比量描边中心）：RTL left 20.7px、宽 200.6px 的容器，area 右缘（加 3px margin）在 246.25 左右，即 border box 右缘 243.28 + 3，而不是取整像素后的 246.69；滚动到 30px 的小 area（LTR、RTL）两缘也都在小数位置；整数位置的容器两种取法相同
- 我们：改前在容器内容坐标里按整像素 floor/ceil，RTL 容器的内容原点带小数时边缘偏出半像素（描边跨两列）；LTR 容器里 area 在小数位置并且滚动时同样偏（实测发现，不限于 RTL）
- 用户可感知：只在小数位置的滚动容器上，area 虚线差 1 像素的抗锯齿
- 能否做、成本：能，小：去掉整像素取整，保留 LayoutUnit
- 做错的代价：低
- 推荐：做
- 处理：已修（021a7580），对照测试 1c39ea45（改前失败：RTL left 20.7px、宽 200.6px 的 8087 像素里 1048 个不同）：RTL（有无滚动条）与 LTR、大 area 不滚动与小 area 滚动后，都与 Chrome 一致
- 决定：已查清并修复：取整是按 LayoutUnit 不是整像素，scroll origin 是整数、不参与小数（依据见「Chrome」）；页面 JS 做得到，不写 limitations

## 进度

- 下一步：用户最终审查；主会话 cherry-pick 合入 dev/0.6.0
- 卡住：无
- 已完成：review-overlays 卡返工：min()/max()/clamp() 求值（757fe258）、RTL iframe 视口滚动条在左（4dcef084）、CSS zoom 下的单位与滚动条（33186a00，limitations e473379c），对照测试 5fe0e9f3、fdc840c9，现 15 例全过；Chrome 实测与源码对照（滚动条在交审后按用户要求补测，ee0d1d57、6bd4de48；复审返工补测竖排、小数尺寸、根的视口滚动条，cb2289c4、8970ffbf，限制 8207557c）；对照测试（eca861f9，改前全失败）；实现（66763e9b）；文档：CHANGELOG、limitations、roadmap、overlay-others 协议对照（591d8cc0）；两路复审（正确性对照 Blink；测试/文档/性能）后返工（203a7fce、f5451641），复审无问题。对照测试当时 12 例全过（小数位置 area 的取整 1c39ea45、021a7580）；overlay 其余对照测试、lint、typecheck 通过。新增一条「JS 做不到」：叠加层盖不住视口的滚动条（8207557c）。
- 范围外：容器有经典滚动条时 flex 叠加层的容器框没扣滚动条（本卡实测，flex 单独显示也差约 600 像素）：由 overlay-flex 会话在 04ffaed0 修好，带滚动条的对照测试在 `overlay-flex.conformance.test.ts`（「a scroller's flex container box leaves out its classic scrollbars」）；本卡顺序用例里 flex 容器已不带 `overflow: hidden`。容器查询的 `lineStyle` 把任何 a=0 的颜色都省掉、Blink 只省 rgba(0,0,0,0)（本卡实测）：review-overlays 卡 O9 已改为复用本卡的 `isTransparent`（0c6478fb）。
