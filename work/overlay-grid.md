# overlay-grid

- 目标：grid 常驻叠加层（Overlay.setShowGridOverlays）与悬停高亮（highlightNode / setInspectMode 的 gridHighlightConfig）的绘制与 Chrome 一致
- 验收：grid 的对照测试已有 `overlay-drawing.conformance.test.ts`（数据对 `Overlay.getGridHighlightObjectsForTest`、截图对 Chrome、跳过非 grid 与非元素，overlay-drawing 卡建立）；本卡的新差异在那里或新文件里加用例，标签对照数据中的位置字段并做截图比对。`overlay-tools.conformance.test.ts` 已不含 grid，只剩未知节点报错（:71-77 一带）
- 负责会话：<未领取>
- 基准版本：<开工时填>（本次读码按 159.0.8154.13、前端 REVISION 3d48567；开工时若已升级，下文行号要重核）
- 开始：<未开始>　最后更新：2026-11-30（overlay-drawing 收尾时按实现现状更新了字段表与各条「我们」）

## 复现与截图

截图不入库，只记生成步骤；随时可在无头 Chrome for Testing（基准版本）下重新生成。

- 测试页：建议新增 `packages/devtools-anywhere/test-support/overlay/grid.html`（路径待定），每种情形一个带 id 的 grid 容器：显式轨道加 gap（含 `fr`、`minmax()`、`repeat()`）、隐式行列、`grid-template-areas`、命名线（一条线多个名字）、`justify-content`/`align-content` 的 center 与 space-between、`direction: rtl`、`writing-mode: vertical-rl`/`vertical-lr`/`sideways-lr`、`transform: rotate()`/`scale()`、`zoom`、subgrid、自身横向滚动的容器、百分比 gap、祖先 `display:none`、贴着视口边（标签要翻进网格）、模态 `<dialog>` 里；另放一个同源 iframe 装基本情形。现有测试是往 fixture.html 里插 HTML（`overlay-tools.conformance.test.ts:14-25`），够几何对照，截图要固定的页面。
- Chrome 截图：命令待定。对照测试里对 `t.chrome` 发 `Overlay.setShowGridOverlays`，配置取前端常驻默认那组（`OverlayPersistentHighlighter.ts:91-110`，颜色固定），等两帧后 `t.page.screenshot()`。先确认无头 Chrome 的 `Page.captureScreenshot` 拍得到检查器叠加层（现有测试只在 DOM 里查我们的叠加层，`overlay.conformance.test.ts:17`）。几何不靠截图：`Overlay.getGridHighlightObjectsForTest` 直接给 Blink 算的 gridInfo（现有测试已在用，`overlay-tools.conformance.test.ts:167-177`；字段见 `highlight_grid_common.ts:188-216`、`css_grid_label_helpers.ts:119-131`，测试接口默认开了哪些待对照源码）。
- 我们的截图：命令待定。同一页面先清掉 Chrome 侧（`gridNodeHighlightConfigs: []`），对 `t.ours` 发同一配置，等两帧（`overlay-tools.conformance.test.ts:61` 的 `frames()`）后截图；像素比较复用 `packages/devtools-anywhere/test-support/png-pixels.ts` 的 `agreement`/`mismatches`（做法见 `domains/emulation/paint/forced-colors.conformance.test.ts`）。截图落盘查看的开关待定，不入库。手动看：`pnpm dev` 加 `pnpm playground`，打开测试页，在 Elements 面板点 grid 徽章。

## 差异

线号标签、区域名、对齐后的轨道偏移、RTL 四条来自 roadmap（开卡时已知），其余是 2026-11-30 读代码新发现的。全部还没有实测；实测后按模板补全各字段。

记法：`tools.ts`、`overlay.ts`、`*.conformance.test.ts` 指 `packages/devtools-anywhere/src/cdp-agent/domains/overlay/` 下的文件，`domains/…` 相对 `packages/devtools-anywhere/src/cdp-agent/`。「源码」指前端 REVISION 3d48567（Chrome 159.0.8154.13 带的 devtools-frontend，本地在 `devtools-frontend.ignore/devtools-frontend/`）：`inspector_overlay/` 是 Chrome 叠加层的绘制代码，`front_end/core/sdk/` 的 `OverlayPersistentHighlighter.ts`、`OverlayModel.ts`、`SDKSettings.ts` 决定 DevTools 发什么配置，下文只写文件名。gridInfo 的坐标由 Blink 算（`third_party/blink/renderer/core/inspector/inspector_highlight.cc` 等），本地没有，依赖它的标「待对照源码」。源码只说明 Chrome 的画法，各条「Chrome」以实测为准。

并入的沙箱 iframe 里的 grid（`tools.ts:366-367` 跳过）归 overlay-others 卡，这里不重复。

**gridHighlightConfig 的 20 个字段**（协议见源码 `third_party/blink/public/devtools_protocol/domains/Overlay.pdl:22-63`，与 `devtools-protocol@0.0.1721318` 相同）：

| 字段 | DevTools 常驻时发的值（`OverlayPersistentHighlighter.ts:81-110`；开关默认值 `SDKSettings.ts:83-109`） | 我们 |
|---|---|---|
| `gridBorderColor` | 主色 | 支持：颜色转给包，画轨道总范围的边框（`highlights/grid.ts`） |
| `gridBorderDash` | false | 支持：转给包，同 Chrome |
| `gridBackgroundColor` | 主色 α0.1 | 支持：转给包，填轨道总范围 |
| `rowLineColor`、`columnLineColor` | 主色 | 支持：每条轨道两边各一条线，包画 |
| `rowLineDash`、`columnLineDash` | true | 支持：网格内的线与延长线都跟它（包画） |
| `cellBorderColor`（弃用） | 不发 | 作 row/columnLineColor 的回退（`highlights/grid.ts`）；Chrome 的回退规则待对照源码 |
| `cellBorderDash`（弃用） | 不发 | 作 row/columnLineDash 的回退；同上 |
| `rowGapColor`、`columnGapColor` | 主色 α0.3 | 支持：包填相邻两条轨道之间 |
| `rowHatchColor`、`columnHatchColor` | 主色 α0.8 | 支持：包画斜线 |
| `showGridExtensionLines` | 「Extend grid lines」，默认 false | 支持：包画，同 Chrome |
| `showPositiveLineNumbers`、`showNegativeLineNumbers` | 「Show line labels」为 line numbers 时 true，默认就是 | 转给包，但没给线号位置数据，所以不画 |
| `showLineNames` | 同一下拉为 line names 时 true，默认 false | 转给包，但没给线名数据，所以不画 |
| `showTrackSizes` | 「Show track sizes」，默认 false | 不给轨道尺寸数据，所以不画 |
| `showAreaNames` | 「Show area names」，默认 false | 转给包，但 `areaNames` 为空，所以不画 |
| `areaBorderColor` | 主色 | 转给包；无区域数据，不画 |

主色是前端给每个 grid 分的颜色（`OverlayPersistentHighlighter.ts:82`）。（overlay-drawing 前）完全忽略的 8 个字段里，hatch 两项和线号两项在 DevTools 默认设置下就会发。

### 线号标签（showPositiveLineNumbers、showNegativeLineNumbers）
- Chrome：<待实测>。源码：`css_grid_label_helpers.ts:382-415` 按 Blink 给的 `positive/negative{Row,Column}LineNumberPositions` 画；正列号标签在给定点上方、正行号在左、负列号在下、负行号在右（:575-703）；相距 20px 以内的跳过，首末两条总画（:219-239）；放不下（离视口边不足 20px）就翻进网格内（:51、:773-806）；底色取 `rowLineColor`/`columnLineColor`，没给用 #1A73E8，字色按亮度取 #121212 或白（:165-177、:984-1005）；Menlo 10px、3px 箭头（`highlight_grid_common.ts:10-186`）。线号点落在哪（如 gap 的哪一侧）由 Blink 定，待对照源码。
- 我们：常驻层已由 Chrome 的 inspector_overlay 包画，但 `highlights/grid.ts` 不给 `positive/negative*LineNumberPositions`，包见字段缺省就不画，所以仍没有线号。补字段即可出标签，排版由包负责；`negative*` 不能给空数组（包抛异常，实测）。
- 用户可感知：<待实测>。Layout 面板「Show line labels」默认是 line numbers（`SDKSettings.ts:104-109`），点开任何 grid 徽章前端都发这两项为 true（`OverlayPersistentHighlighter.ts:88-89、103-104`），我们一个标签也没有。
- 能否做、成本（估计）：能。正线号的点就是已算出的轨道边。负线号按 CSS 规范从显式网格末端倒数，而 resolved 的 `grid-template-*` 把隐式轨道一并列出、不分显隐（`tools.ts:29-36` 只取 px），要从声明值（`repeat()` 展开）或 `grid-template-areas` 求显式网格大小，项目负向放置产生的前导隐式轨道还要看项目位置，这是主要成本。排版有两条路线：A 照 `css_grid_label_helpers.ts` 移植，估计 300–500 行，`tools.ts`（现 431 行）宜把 grid 拆成单独文件；B 在页面里跑前端 gn 构建产出的 inspector_overlay 包（`out/Anywhere/resources/inspector_overlay/main.js`，现存一份旧构建约 86 KB），我们只算 Blink 那半的 gridInfo，绘制与 Chrome 同源，要评估页面 CSP、iframe 隔离和按需加载（同 `accessibility.js`）。两条路线都不进探针，都要按 DEV.md 更新 THIRD_PARTY_LICENSES。
- 做错的代价：A 低，纯绘制，可改回；B 中，多一个按需加载产物和一层 iframe，撤回要改结构。
- 推荐：做，理由：默认设置下最显眼的差异。
- 处理：已拍板
- 决定：路线 B（用户 2026-11-30），由 overlay-drawing 接入绘制层

### 线名标签（showLineNames）
- Chrome：<待实测>。源码：开了 `showLineNames` 就不画线号，改画线名（`css_grid_label_helpers.ts:188-196、313-334`），位置来自 Blink 的 `rowLineNameOffsets`/`columnLineNameOffsets`；同一位置的名字合进一个标签、最多 3 个（:56、:247-268、:475-484），超过 100px 出省略号（`highlight_grid_common.ts:48-53`）。`grid-template-areas` 隐式产生的 `*-start`/`*-end` 算不算，待对照源码。
- 我们：不画：`highlights/grid.ts` 不给 `row/columnLineNameOffsets`；`tracks()` 仍丢掉 resolved 值里的 `[名字]`。
- 用户可感知：<待实测>。「Show line labels」选 line names 时前端发 `showLineNames: true`、线号两项 false（`OverlayPersistentHighlighter.ts:88-90`），我们什么也不画。
- 能否做、成本（估计）：能。resolved 的 `grid-template-*` 带显式线名（`tools.ts:29` 注释的例子），按位置对上即可，约 30–50 行；排版与线号共用。
- 做错的代价：低。
- 推荐：做，随线号同一路线。
- 处理：随「线号标签」的拍板
- 决定：

### 轨道尺寸标签（showTrackSizes）
- Chrome：<待实测>。源码：每条轨道一个标签，文字是「声明尺寸·计算尺寸」，如 `1fr·244px`，计算值保留两位小数、去掉 `.00`，没有声明尺寸时只显示计算值（`css_grid_label_helpers.ts:420-448`）；位置取 Blink 给的 `columnTrackSizes`/`rowTrackSizes` 的 x、y。
- 我们：不画：`highlights/grid.ts` 不给 `columnTrackSizes`/`rowTrackSizes`（包按有无这两个字段决定画不画）。
- 用户可感知：<待实测>。「Show track sizes」默认关（`SDKSettings.ts:90-95`），打开才发。
- 能否做、成本（估计）：计算尺寸能，就是 resolved 值里的 px。声明尺寸 getComputedStyle 给不出，要从 CSS 域取匹配规则与内联样式的声明值，再把 `repeat()`（含 auto-fill/auto-fit）展开到每条轨道，估计中等；跨域样式表读不到声明值。
- 做错的代价：低。
- 推荐：做；读不到声明值的情形确认后记 limitations。
- 处理：随「线号标签」的拍板
- 决定：

### 区域名（showAreaNames、areaBorderColor）
- Chrome：<待实测>。源码：按 Blink 给的 `areaNames`（每个命名区域一条路径）2px 描边，颜色取 `areaBorderColor`，没给时不设 strokeStyle、沿用画布当前值（`highlight_grid_common.ts:261-263、414-443`）；名字标签放在区域的起点角，竖排和 sideways 换角（`css_grid_label_helpers.ts:489-510`）。Blink 是否只在 `showAreaNames` 时给 `areaNames`，待对照源码。
- 我们：不画：`highlights/grid.ts` 给的 `areaNames` 是空对象；`areaBorderColor` 原样转给包，有区域数据就能画。
- 用户可感知：<待实测>。「Show area names」默认关（`SDKSettings.ts:83-88`）；打开后前端发 `showAreaNames: true` 和 `areaBorderColor`（`OverlayPersistentHighlighter.ts:106、108`）。
- 能否做、成本（估计）：能。`grid-template-areas` 的 computed 值能从 getComputedStyle 读到，配上已算出的轨道边界就得到每个区域的矩形；约 60–100 行，排版与线号共用。
- 做错的代价：低。
- 推荐：做，随线号同一路线。
- 处理：随「线号标签」的拍板
- 决定：

### 间隙斜线（rowHatchColor、columnHatchColor）
- Chrome：<待实测>。源码：间隙先填 gapColor，再用斜线图案填 hatchColor（`highlight_grid_common.ts:251-259、445-471`）：1×5px 的短线、线内间隔 3px、线距 10px，转 −45° 再加元素的 `rotationAngle`，行间隙方向翻转（`highlight_common.ts:145-200`）。
- 我们：已画：hatch 颜色原样转给包，斜线同 Chrome（`overlay-drawing.conformance.test.ts` 像素对照）。`rotationAngle` 按变换算（度数取整，与 Chrome 数据一致）。本条可视为解决，收尾时核一下竖排。
- 用户可感知：<待实测>。前端常驻配置总带 hatch（`OverlayPersistentHighlighter.ts:85、93、95`），有 gap 的 grid 一开叠加层就有这处差别。
- 能否做、成本（估计）：能，低：SVG `<pattern>` 加 `patternTransform` 旋转，填与 gap 同一矩形；约 20–30 行。
- 做错的代价：低。
- 推荐：做，理由：默认就发、成本低。
- 处理：<待定：实测后按推荐>
- 决定：

### 延长线的画法（showGridExtensionLines）
- Chrome：<待实测>。源码：线色给了才画；从画布边画到线段一端、再从另一端画到对边，网格内那段不重画；虚实跟 `rowLineDash`/`columnLineDash`，线宽 1；斜线按斜率延长（`highlight_grid_common.ts:270-281、353-408`）。
- 我们：已画：包按 `rowLineDash`/`columnLineDash` 画、在网格两端外延，同 Chrome。本条可视为解决。
- 用户可感知：<待实测>。「Extend grid lines」默认关（`SDKSettings.ts:97-102`）；DevTools 发的线本来是虚线（`OverlayPersistentHighlighter.ts:100-101`），虚实不一致只在别的客户端发实线时出现。
- 能否做、成本（估计）：能，低：拆成两段、虚实跟线；约 10 行。
- 做错的代价：低。
- 推荐：做。
- 处理：<待定：实测后按推荐>
- 决定：

### 边框、背景的范围与像素对齐
- Chrome：<待实测>。gridBorder 是 Blink 给的路径（`getGridHighlightObjectsForTest` 的 `gridBorder` 可直接对照），是内容盒还是轨道总范围待实测。源码：路径的点取整到整数 px（`highlight_common.ts:78-82`），线平移 0.5px 再描（`highlight_grid_common.ts:237、337、359、454`）。
- 我们：`gridBorder` 给轨道总范围（实测 Chrome 也是轨道总范围，不是内容盒）；半像素平移、线宽由包处理，同 Chrome。没有轨道时宽高为 0，Chrome 未实测。
- 用户可感知：<待实测>。轨道没占满容器（宽容器里 `grid-template-columns: 100px 100px`）时边框若不一致一眼可见；发虚只在 DPR 1 的屏上看得出。
- 能否做、成本（估计）：能，低：范围按实测改；坐标取整加 0.5，或 `shape-rendering: crispEdges`；约 10 行。
- 做错的代价：低。
- 推荐：实测后按 Chrome 改。
- 处理：<待定：实测后按推荐>
- 决定：

### 对齐后的轨道偏移（align/justify-content）
- Chrome：<待实测>。线与间隙的坐标由 Blink 给，`getGridHighlightObjectsForTest` 的 rows、columns、rowGaps、columnGaps 可直接对照；Blink 怎么算待对照源码。
- 我们：未处理：`highlights/grid.ts` 仍从内容盒起点排轨道（实测 Chrome 含偏移：100px 网格在 300px 容器里居中，Chrome 画在 108..208，我们 8..108）。
- 用户可感知：<待实测>。用 `justify-content: center` 把定宽轨道居中的布局常见。
- 能否做、成本（估计）：能，低到中：剩余空间 = 内容盒尺寸 − 轨道和 − gap ×（n − 1），按 content-distribution 规则算起点偏移和每个间隔的增量（含 `safe`、溢出时的回退、只有一条轨道时 `space-*` 的回退）；约 50–100 行。间隙填色包不包括分进去的空间看实测。
- 做错的代价：低。
- 推荐：做，理由：常见布局、成本低。
- 处理：<待定：实测后按推荐>
- 决定：

### 从右到左布局（RTL）
- Chrome：<待实测>。源码的绘制侧不分方向，方向体现在 Blink 给的坐标和线号顺序里，待对照源码。
- 我们：未处理：列仍从内容盒左边往右排（`highlights/grid.ts`）。
- 用户可感知：<待实测>。只在 RTL 页面（阿拉伯语、希伯来语等）上出现。
- 能否做、成本（估计）：能，低：按 `direction` 从内容盒右边往左排；约 10–20 行；线号的编号方向随之定。
- 做错的代价：低。
- 推荐：做，理由：成本低；与竖排一起按「起点角与轴向」处理。
- 处理：<待定：实测后按推荐>
- 决定：

### 竖排书写模式（writing-mode: vertical-*、sideways-*）
- Chrome：<待实测>。源码：按 Blink 给的 `writingMode` 和 `writingModeRoot` 把线、间隙、区域整体旋转或镜像（`highlight_grid_common.ts:224-226、289-320`），标签的箭头方向随之换（`css_grid_label_helpers.ts:812-901`）。
- 我们：未处理：`highlights/grid.ts` 固定给 `writingMode: 'horizontal-tb'`，按横排算行列；改成竖排时要同时改坐标与 writingMode（包会按 writingMode 旋转画布，见 `highlight_grid_common.ts` 的 applyWritingModeTransformation）。
- 用户可感知：<待实测>。只在竖排页面（中日文竖排）上出现，少见；出现就整套都错。
- 能否做、成本（估计）：能，低到中：按 `writing-mode` 和 `direction` 把列、行映射到物理轴和起点角；约 30–50 行；标签的方向随「线号标签」另算。
- 做错的代价：低。
- 推荐：做，与 RTL 一起做。
- 处理：<待定：实测后按推荐>
- 决定：

### 变换与缩放（transform、zoom）
- Chrome：<待实测>。源码：路径坐标是 Blink 按元素的变换映射到视口后给的，另给 `rotationAngle` 供斜线转向（`highlight_grid_common.ts:251-259`、`highlight_common.ts:194`）；映射方式待对照源码。
- 我们：已处理：点经 `borderBoxToTop`（变换矩阵、CSS zoom 用 `currentCSSZoom`、同源 iframe 经 `frameToTop`）映射到顶层视口；旋转、zoom、iframe 内的 grid 与 Chrome 数据一致（对照测试）。html 元素本身带 zoom/transform 时叠加层 iframe 会错位，记在 overlay-top-layer 卡。
- 用户可感知：<待实测>。带变换的 grid（动画中的卡片、整体缩放的区域）上线会歪或短一截。
- 能否做、成本（估计）：能，中：在元素本地坐标里算线，再用盒模型那套局部到视口的矩阵（`domains/dom/dom.ts:109-129` 的 `transformedLayout`）映射成任意四边形和折线，`Shapes` 要从矩形、直线扩到多边形；约 50–80 行。
- 做错的代价：低。
- 推荐：做。
- 处理：<待定：实测后按推荐>
- 决定：

### subgrid
- Chrome：<待实测>（只画子网格自己的线，还是连父网格一起；Blink 侧待对照源码）。
- 我们：未处理，同前：subgrid 方向的 resolved 值没有 px，`tracks()` 取不到轨道（`highlights/grid.ts`）。
- 用户可感知：<待实测>。给子网格开叠加层几乎什么都看不到。
- 能否做、成本（估计）：能，中：子网格的轨道就是父网格在其跨度内的轨道，要沿父链取父网格的轨道再按子网格所占的线截取；约 50–100 行。
- 做错的代价：低。
- 推荐：做（实测定 Chrome 画法后）。
- 处理：<待定：实测后按推荐>
- 决定：

### 自身滚动的 grid 容器
- Chrome：<待实测>（容器内容滚动时线跟不跟着动、超出容器的轨道裁不裁）。
- 我们：未处理：轨道从内容盒起点算，不减容器自己的 `scrollLeft`/`scrollTop`（`highlights/grid.ts`）。
- 用户可感知：<待实测>。轨道比容器宽、横向滚动的 grid（卡片横滑）常见。
- 能否做、成本（估计）：能，低：减去滚动偏移（RTL 下 `scrollLeft` 为负）；裁剪看实测；约 10–20 行。
- 做错的代价：低。
- 推荐：实测有差异就做。
- 处理：<待定：实测后按推荐>
- 决定：

### 读 computed style 的边角情形（百分比或 calc() 的 gap、没有盒子的 grid）
- Chrome：<待实测>。
- 我们：gap 仍 `parseFloat` 读（`highlights/grid.ts`），百分比 gap 的情形未实测；没有盒子的 grid（祖先 display:none、所在 iframe 隐藏）已跳过，同 Chrome（对照测试覆盖隐藏 iframe）。
- 用户可感知：<待实测>。百分比 gap 在响应式布局里不少见；没有盒子的情形出现在切走的标签页、折叠面板里的 grid 上，叠加层没关时左上角冒出残线。
- 能否做、成本（估计）：能，低：百分比按内容盒宽高折算，`calc()` 可用 Typed OM（`computedStyleMap()`）拆开再折算；元素没有盒子（`getClientRects().length === 0`）时不画；约 10–30 行。
- 做错的代价：低。
- 推荐：做。
- 处理：<待定：实测后按推荐>
- 决定：

### 顶层元素里的 grid（模态 dialog、popover、全屏）
- Chrome：<待实测>。
- 我们：叠加层 iframe（`drawing.ts`）同样是 fixed 加最大 z-index，问题不变，归 overlay-top-layer 卡。
- 用户可感知：<待实测>。在打开的模态对话框里检查 grid 时看不到叠加层。
- 能否做、成本（估计）：能，中：把叠加层放进顶层（`popover="manual"`），页面再开顶层元素时重新置顶，并保持在 `<devtools-anywhere>` 面板之下；视觉缺陷遮罩已有同样的做法（`domains/emulation/paint/vision.ts:97-103` 的 `raise()`）；所有叠加层共用。
- 做错的代价：中：会和页面自己的顶层元素互动，可改回。
- 推荐：做；跨卡，归属待定。
- 处理：已拍板（另开 overlay-top-layer）
- 决定：另开卡片 overlay-top-layer（用户 2026-11-30）；本卡不再处理

### 悬停高亮里的 grid（Overlay.highlightNode 的 gridHighlightConfig）
- Chrome：<待实测>。源码：前端悬停节点（mode `all`）时 highlightConfig 总带 gridHighlightConfig（线色、间隙色和斜线，`OverlayModel.ts:606-620`）；在样式面板悬停 `gap`/`row-gap`/`column-gap`、`grid-template-areas`、`grid-template-columns`/`rows` 时也发相应的 grid 配置（:679-693、:717-742）；叠加层用常驻叠加层同一个 `drawLayoutGridHighlight` 画（`tool_highlight.ts:189-195`）。
- 我们：（常驻层已改由包画，悬停层未改）highlightNode 只画四层盒模型和信息标签（`overlay.ts` 的 Highlighter），gridHighlightConfig 整个被忽略（flex、容器查询的子配置也一样）。
- 用户可感知：<待实测>。在 Elements 面板悬停 grid 容器、在样式面板悬停 grid 属性都是高频操作。
- 能否做、成本（估计）：能，增量低：把 `drawGrid` 抽成能画进高亮层的函数，highlightNode 带 gridHighlightConfig 时一起画；但这不在本卡 `Overlay.setShowGridOverlays` 的范围内。
- 做错的代价：低。
- 推荐：做，并入本卡（与常驻叠加层共用绘制代码）；flex 那部分同理归 overlay-flex。
- 处理：已拍板（并入本卡）
- 决定：并入本卡（用户 2026-11-30）

## 绘制层（overlay-drawing 交接，2026-11-30）

- grid 已由 Chrome 的 inspector_overlay 包绘制：`domains/overlay/highlights/grid.ts` 产出 Blink `gridInfo` 格式的数据，`drawing.ts` 交给包画。补差异只需在 `gridHighlight()` 里补字段：`positive/negative*LineNumberPositions`、`row/columnLineNameOffsets`、`columnTrackSizes`/`rowTrackSizes`、`areaNames`、`writingMode`（现在固定 `horizontal-tb`）、对齐偏移。包按字段有无决定画不画，缺省即不画；`negative*` 给空数组会让包抛异常（实测）。
- 实测的 Blink 格式（基准版本）：`gridBorder` 是轨道总范围（含对齐偏移）；`rows` 每条轨道起边从左到右、止边从右到左，`columns` 起边从上到下、止边从下到上；`rowGaps`/`columnGaps` 每对相邻轨道一个矩形，gap 为 0 也输出；`rotationAngle` 为度数。
- 对照测试：`overlay-drawing.conformance.test.ts`（数据对 `getGridHighlightObjectsForTest`，像素对 Chrome 截图），新字段在那里加用例。

## 进度

- 下一步：
  1. 实测（基准版本的无头 Chrome for Testing，本机 `~/.cache/chrome-for-testing` 已有 159.0.8154.13）：在测试页上逐个情形取 `Overlay.getGridHighlightObjectsForTest`，补全各条「Chrome」；确认无头截图拍得到 Chrome 的叠加层，拍得到再定截图命令。
  2. 补读 Blink 源码（`refs/tags/<基准版本>` 的 `third_party/blink/renderer/core/inspector/inspector_highlight.cc`、`inspector_overlay_agent.cc`，本轮未下载）：gridInfo 的构造（线、gap、边框、线号点、线名、轨道尺寸、区域）、`cellBorderColor`/`cellBorderDash` 的回退、`areaNames` 何时给、测试接口用的默认配置。
  3. 把差异写成会失败的对照测试（`overlay-grid.conformance.test.ts`）。
  4. 已拍板（2026-11-30）：路线 B；悬停高亮并入本卡；顶层元素另开 overlay-top-layer。
- 卡住：无
- 已完成：读码盘点（2026-11-30）：字段对照表、12 条新差异、验收文件与测试页方案；未实测，无代码改动，未提交
