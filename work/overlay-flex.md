# overlay-flex

- 目标：flex 常驻叠加层（`Overlay.setShowFlexOverlays`）与悬停高亮（`highlightNode` / `setInspectMode` 里的 flex 容器与 flex 项）的绘制与 Chrome 一致
- 验收：
  - 新增 `packages/devtools-anywhere/src/cdp-agent/domains/overlay/overlay-flex.conformance.test.ts`（建议名，flex 专用）全绿：几何对照 Chrome 的高亮数据，线型与斜线对照截图像素（取法见「复现与截图」）
  - 常驻层的几何、像素对照与「非 flex 元素、非元素节点跳过」已在 `overlay-drawing.conformance.test.ts`（overlay-drawing 卡建立），本卡在那里或新文件里补用例；`overlay-tools.conformance.test.ts` 已不含 flex
  - 悬停高亮（`overlay.ts` 的 Highlighter，盒子仍是 div/SVG）的 flex 部分另建对照。overlay-grid 卡（2026-11-30）已让悬停的 grid 由包画：Highlighter 把元素和配置交给第二个绘制层（`registerOverlay` 里的 `gridDrawing`，`OverlayDrawing(…, 'overlay-highlight-drawing', above=true)`，插在高亮层之后，用常驻模式的 `drawGridHighlight`）；flex 可在同一回调里按 `flexContainerHighlightConfig` 再推一条 `drawFlexContainerHighlight`，对照做法见 `overlay-grid.conformance.test.ts` 的 highlightNode 用例
- 负责会话：<未领取>
- 基准版本：159.0.8154.13（本次读码所据，devtools-frontend REVISION `3d485675`；实测开工时若前端已升级，按 README 改）
- 开始：<未开始>　最后更新：2026-11-30（overlay-drawing 收尾时按实现现状更新了各条「我们」）

## 复现与截图

截图不入库，只记生成步骤；随时可在无头 Chrome for Testing（基准版本）下重新生成。

- 测试页：建议新增 `packages/devtools-anywhere/test-support/overlay-flex.html`（名字待定；也可像 `overlay-tools.conformance.test.ts:14-25` 那样在测试里插 HTML）。每种情况一个带 id 的容器：
  - 单行：`justify-content: space-between` + `column-gap`，项高矮不一，`align-items: flex-start`
  - 多行：`flex-wrap: wrap` + `align-content: space-around` + `row-gap`
  - 方向：`flex-direction: column`、`row-reverse`，`flex-wrap: wrap-reverse`，`direction: rtl`，`writing-mode: vertical-rl`
  - `align-items`：`flex-start`、`center`、`flex-end`、`stretch`、`baseline`
  - 项：有 margin 和 `margin: auto` 的、调过 `order` 的、`display: contents` 的子元素、`::before` 项、容器里直接的文本、`position: absolute` 的子元素
  - 容器：`transform: rotate(10deg)` 的、有滚动条且内容溢出的、同源 iframe 里的、`display: -webkit-box` 的、`<button style="display:flex">`
  - 悬停用：`flex: 1 1 50px` 与 `flex-basis: auto` 的项
- Chrome 截图（命令待定）：在 conformance 测试里只对 Chrome 一侧发 `Overlay.setShowFlexOverlays`，再 `t.page.screenshot({ type: 'png' })`。配置两组：前端的常驻配置（`front_end/core/sdk/OverlayPersistentHighlighter.ts:116-122`：`containerBorder` dashed、`itemSeparator` dotted、`lineSeparator` dashed、两种 DistributedSpace 只给 `hatchColor`；颜色取前端调色板的第一种 `#F59794`，`front_end/core/sdk/OverlayColorGenerator.ts:18-19`），和全部字段都给的一组。Chrome 的叠加层会不会进 `Page.captureScreenshot` 待实测；不进就改用 `Overlay.getHighlightObjectForTest` 取几何（会不会带 `flexInfo` 也待实测）。
- 我们的截图（命令待定）：同一页只对我们一侧发同样的命令，等两帧（`overlay-tools.conformance.test.ts:61` 的 `frames()`）后 `t.page.screenshot`；两张图用 `packages/devtools-anywhere/test-support/png-pixels.ts`（`decodePng`、`mismatches`）按容器区域比，做法同 `emulation/paint/forced-colors.conformance.test.ts:188`。截图写到哪个临时目录待定。
- 环境：基准版本的 CfT（`pnpm dlx @puppeteer/browsers@2 install chrome@159.0.8154.13 --path ~/.cache/chrome-for-testing`）；`pnpm build` 后经测试锁跑 `node --test <测试文件>`。手工看：`pnpm dev` + `pnpm playground`，在 Elements 的 Layout 窗格勾选 flex 容器；Chrome 一侧用同版本有头 CfT 自带的 DevTools 开同一页。

## 协议字段对照

协议：检出里的 `third_party/blink/public/devtools_protocol/domains/Overlay.pdl:66-111, 200, 472`，与 npm 的 devtools-protocol 0.0.1721318 这几个类型相同。「前端常驻」是 `OverlayPersistentHighlighter.ts:116-122` 发给 `setShowFlexOverlays` 的；「前端悬停」是 `OverlayModel.ts` 的 `#buildHighlightConfig` 按模式发给 `highlightNode` / `setInspectMode` 的（两者都在 `front_end/core/sdk/`）。模式：`all` 是 Elements 悬停与 inspect 模式（`:332, 348, 573`），其余是 Styles 窗格悬停对应属性（`front_end/panels/elements/StylesSidebarPane.ts:167-180`）。

| 字段 | 前端常驻 | 前端悬停（模式） | 我们 |
|---|---|---|---|
| `FlexNodeHighlightConfig.nodeId` | 是 | — | 支持：未知 id 报错同 Chrome（`overlay-tools.conformance.test.ts:79-84`）；任一 id 失败整条不生效（`tools.ts:362-373`）；非元素跳过（`:369-370`）；非 flex 元素不画（`:129`）；合并沙箱 iframe 的节点跳过（`:366-367`，归 overlay-others 卡） |
| `containerBorder`（LineStyle） | dashed | all、gap 系、justify-content、align-content、align-items | 常驻：包画（数据 `highlights/flex.ts`）；悬停：忽略 |
| `lineSeparator`（LineStyle） | dashed | all、align-items | 常驻：原样转给包画；悬停：忽略 |
| `itemSeparator`（LineStyle） | dotted | all | 常驻：包画，画法同 Chrome；悬停：忽略 |
| `mainDistributedSpace`（BoxStyle） | 只给 hatchColor | all、justify-content | 常驻：原样转给包画；悬停：忽略 |
| `crossDistributedSpace`（BoxStyle） | 只给 hatchColor | all、align-content | 常驻：原样转给包画；悬停：忽略 |
| `rowGapSpace`（BoxStyle） | 不发 | all、gap、row-gap | 常驻：原样转给包画；悬停：忽略 |
| `columnGapSpace`（BoxStyle） | 不发 | all、gap、column-gap | 常驻：原样转给包画；悬停：忽略 |
| `crossAlignment`（LineStyle） | 不发 | align-items | 常驻：原样转给包画；悬停：忽略 |
| `FlexItemHighlightConfig.baseSizeBox`（BoxStyle） | 无此配置 | all、flexibility（都只给 hatchColor） | 忽略 |
| `FlexItemHighlightConfig.baseSizeBorder`（LineStyle） | 无此配置 | all、flexibility（dotted） | 忽略 |
| `FlexItemHighlightConfig.flexibilityArrow`（LineStyle） | 无此配置 | all、flexibility | 忽略 |
| `LineStyle.color` | | | 支持（`tools.ts:14`，`a` 缺省为 1）；不给颜色就不画，同 Chrome（`inspector_overlay/highlight_common.ts:38`） |
| `LineStyle.pattern` | | | 常驻：包画，dashed `3 3`、dotted `2 2` 同 Chrome |
| `BoxStyle.fillColor` / `hatchColor` | | | 常驻：包画；悬停：没有实现 |

`FlexItemHighlightConfig` 只在 `HighlightConfig` 里有，`setShowFlexOverlays` 的配置只含 `flexContainerHighlightConfig`（`Overlay.pdl:200`）。`HighlightConfig.flexContainerHighlightConfig` 与 `flexItemHighlightConfig` 我们整个忽略：悬停只画四个盒子和尺寸标签（`overlay.ts:160-184`）。

## 差异

前两条来自 roadmap（开卡时已知），其余是 2026-11-30 读代码新发现的；都还没有实测。「Chrome」一栏里的「源码」是读码所得、未实测：只引 devtools-frontend 检出里 Chrome 用来画叠加层的 `inspector_overlay/`（`update` 按 Chrome 159.0.8154.13 取的那个提交）和决定发什么配置的 `front_end/`；行、项、gap、基线等几何数据由 C++ 端算好再交给它画，本地没有那部分源码，都标「待对照源码」。

路径简写：`inspector_overlay/…`、`front_end/…` 指 `devtools-frontend.ignore/devtools-frontend/` 下（REVISION `3d485675`）；`tools.ts`、`overlay.ts` 指 `packages/devtools-anywhere/src/cdp-agent/domains/overlay/` 下，`dom.ts` 指同级的 `dom/dom.ts`。本卡的改动都在 Overlay 域，打进 `devtools-anywhere.iife.js`（`cdp-agent/index.ts:27, 198`），不进探针，不影响探针体积。合并的沙箱 iframe 里的节点被 `setShowFlexOverlays` 跳过（`tools.ts:366-367`），归 overlay-others 卡，本卡不重复。

### 剩余空间分布（justify/align 的空白区：mainDistributedSpace / crossDistributedSpace）
- Chrome：<待实测>。源码：`drawFlexSpace`（`inspector_overlay/highlight_flex_common.ts:245-323`）。主轴空白按行画：行框（只有一行时就是容器框，`:590-591`）挖掉各项，项先在交叉轴撑满所在行（`:592`）再挖，所以项在交叉轴方向上的空当不算（`:296-308`）；交叉轴空白只在多于一行时画：容器框挖掉各行（`:256, 285-294`）。`fillColor` 是实色填充，`hatchColor` 是斜线（`:539-559`）：1px 宽、实 5 空 3 的短划，线距 10px，转 -45° 再加行或容器自身的旋转角，图案锚在画布（视口）原点（`inspector_overlay/highlight_common.ts:145-200`）。前端常驻配置两项都只给 `hatchColor`，用容器的颜色（`front_end/core/sdk/OverlayPersistentHighlighter.ts:120-121`）。
- 我们：常驻：包按我们给的 lines/itemBorder 画，主轴、交叉轴空白区与 Chrome 截图对上（像素对照）（2026-11-30 overlay-drawing 后：常驻层由 Chrome 的 inspector_overlay 包画，数据来自 `highlights/flex.ts`，对照测试在 `overlay-drawing.conformance.test.ts`）；悬停高亮仍不画。剩下的只有悬停一侧。
- 用户可感知：<待实测>。触发：Layout 窗格的 Flexbox 列表勾选、Elements 树点 flex 徽章（`front_end/panels/elements/LayoutPane.ts:166`、`DOMTreeElementWidget.ts:2985`）；Styles 窗格悬停 `justify-content` / `align-content` 走悬停高亮（见「悬停高亮里的 flex 容器」）。
- 能否做、成本：能（估计）。依赖「行分隔线与分行」；按 Chrome 的挖洞方式出空白区，斜线用 SVG `<pattern>`（`patternUnits="userSpaceOnUse"`，锚在视口原点，与 Chrome 一致），pattern 的 id 落在页面文档里，要取不会和页面撞车的名字。约 60–100 行；不进探针。
- 做错的代价：低，只影响叠加层的画面，可改回。
- 推荐：做（初步，待实测确认），理由：前端常驻配置本来就带这两项，勾上就看得到；纯绘制、可逆。
- 处理：<待定>（实测后定）
- 决定：

### gap（rowGapSpace / columnGapSpace）
- Chrome：<待实测>。源码：前端常驻配置不发这两项（`front_end/core/sdk/OverlayPersistentHighlighter.ts:116-122`），这时 gap 既不单独画，也不从空白区挖掉，跟着上一条一起画斜线（`inspector_overlay/highlight_flex_common.ts:258-260, 287-292, 300-305`）。给了才单独画：横向流时主轴 gap 用 `columnGapSpace`、交叉轴用 `rowGapSpace`（`:251-252`）；gap 块以 C++ 端给的 `mainGap` / `crossGap` 为宽，居中放在相邻两项（两行）之间，坐标取整（`:604-698`）；交叉轴 gap 只在多于一行时画（`:259-260`）；四种 BoxStyle 颜色都相同时整块一次画（`:262-284`）。前端只在悬停时发：Elements 悬停与 inspect 模式（`front_end/core/sdk/OverlayModel.ts:643-650`），Styles 窗格悬停 `gap` / `row-gap` / `column-gap`（`:695-715`）。`mainGap` / `crossGap` 取计算值还是实际间距，待对照源码。
- 我们：常驻：包按 `mainGap`、`crossGap` 和分行画，与 Chrome 数据一致（2026-11-30 overlay-drawing 后：常驻层由 Chrome 的 inspector_overlay 包画，数据来自 `highlights/flex.ts`，对照测试在 `overlay-drawing.conformance.test.ts`）；悬停高亮仍不画（`overlay.ts` 的 Highlighter）。
- 用户可感知：<待实测>。常驻层上的 gap 取决于上一条；单独的 gap 画法只在悬停时出现。
- 能否做、成本：能（估计）。`column-gap` / `row-gap` 的计算值可读；有了分行和项框后约 30 行；不进探针。
- 做错的代价：低。
- 推荐：做（初步，待实测确认），和「剩余空间分布」一起；悬停部分随「悬停高亮里的 flex 容器」的决定。
- 处理：<待定>（实测后定）
- 决定：

### 项分隔线（itemSeparator）的画法
- Chrome：<待实测>。源码：每个项先在交叉轴撑满所在行（只有一行时撑满容器框）（`inspector_overlay/highlight_flex_common.ts:590-592`），再只画它在主轴上的起、止两条边：横向流时是左右两条竖线，长度等于行高；与下一项正好相接时终边不重复画（`:211-230, 706-710`）。项在交叉轴上的两条边不画。前端常驻配置给 dotted（`front_end/core/sdk/OverlayPersistentHighlighter.ts:118`）。项框（数据里叫 `itemBorder`，`:19-22`）是 margin 盒还是 border 盒，待对照源码。
- 我们：常驻：已由包画，画法同 Chrome（2026-11-30 overlay-drawing 后：常驻层由 Chrome 的 inspector_overlay 包画，数据来自 `highlights/flex.ts`，对照测试在 `overlay-drawing.conformance.test.ts`）；悬停仍不画。
- 用户可感知：<待实测>。项高矮不一、`align-items` 不是 `stretch`、项有交叉轴 margin 时最明显。
- 能否做、成本：能（估计），依赖分行；改画法约 30 行，`overlay-tools.conformance.test.ts:214-217` 的断言要跟着改；不进探针。
- 做错的代价：低。
- 推荐：做（初步，待实测确认）。
- 处理：<待定>（实测后定）
- 决定：

### 行分隔线（lineSeparator）与分行
- Chrome：<待实测>。源码：只在多于一行时画（`inspector_overlay/highlight_flex_common.ts:224-225, 231-233`）；每行在主轴撑满容器框（`:591`），画这一行交叉轴的起、止两条边（横向流时是上下两条横线），与下一行正好相接时不重复画（`:700-704`）。前端常驻配置给 dashed（`front_end/core/sdk/OverlayPersistentHighlighter.ts:119`）。怎么分行，`isHorizontalFlow` / `isReverse` 怎么定（`flex-direction`、`wrap-reverse`、`direction`、`writing-mode` 各算什么），都在 C++ 端，待对照源码。
- 我们：常驻：已分行（主轴回退且交叉轴越过当前行即换行，方向按 flex-direction、direction、writing-mode 定号），包画行分隔线；换行、column、rtl、竖排、负 margin、对齐错开、交叉轴负 margin 均与 Chrome 的 lines 一致（2026-11-30 overlay-drawing 后：常驻层由 Chrome 的 inspector_overlay 包画，数据来自 `highlights/flex.ts`，对照测试在 `overlay-drawing.conformance.test.ts`）。
- 用户可感知：<待实测>；`flex-wrap` 换了行的容器。
- 能否做、成本：能（估计）：按 `order` 排好的项沿主轴前进，位置回退就是换行（与 Chrome 的规则是否一致，待对照源码）；要处理反向、`wrap-reverse`、RTL、竖排。分行约 40–60 行，是前三条和「交叉轴对齐线」的共同前提；不进探针。
- 做错的代价：低。
- 推荐：做（初步，待实测确认）。
- 处理：<待定>（实测后定）
- 决定：

### 交叉轴对齐线（crossAlignment）
- Chrome：<待实测>。源码：每行按 C++ 端给的 `alignItemsStyle` 画 2px 的对齐线（`inspector_overlay/highlight_flex_common.ts:61, 461-466`），线的中点旁画一个填该色、描 1px 白边的箭头（`:480-537`）：`flex-start`、`flex-end` 各一条，`center` 在行中线上画方向相反的两条，`stretch` / `normal` 在行的两边各一条，`baseline` 用这一行第一项的基线、只在横向流画；其余取值不画（`:358-459`）。前端只在 Styles 窗格悬停 `align-items` 时发（`front_end/core/sdk/OverlayModel.ts:770-782`，走 `highlightNode`），常驻配置不发。`alignItemsStyle` 的取值（`start`、`self-start`、`safe center` 等会不会归一）和基线怎么算，待对照源码。
- 我们：常驻：包按 `alignItemsStyle` 画；但每项 `baseline` 我们给 0，`align-items: baseline` 时对齐线画在子项顶端（Chrome 画在第一项文字基线，实测 Chrome 给 17、20 这类值）。页面 JS 没有读基线的 API，只能近似（零尺寸 inline-block 探针、Range 首行盒加 `measureText` 的 ascent、无文字时按规范由盒边合成），要实测误差再定，做不准就记 limitations。悬停仍不画。
- 用户可感知：<待实测>；只在 Styles 窗格悬停 `align-items` 时（不做悬停的话这条随之推迟）。
- 能否做、成本：除 `baseline` 外能（估计），含箭头约 60–80 行，依赖分行；`baseline` 在页面 JS 里没有取元素基线的接口，只能近似（如第一行文字的 Range 矩形加字体度量）；不进探针。
- 做错的代价：低。
- 推荐：随「悬停高亮里的 flex 容器」的决定；`baseline` 做不准就写进 limitations（初步）。
- 处理：<待定>（实测后定）
- 决定：

### 线型与线条位置（dotted、半像素）
- Chrome：<待实测>。源码：`drawPathWithLineStyle`（`inspector_overlay/highlight_common.ts:36-52`）线宽 1，dashed 为 `[3, 3]`，dotted 为 `[2, 2]`，整体平移 (0.5, 0.5)；坐标先取整（`buildPath`，`:78, 82`）。
- 我们：常驻：包画，dotted 为 `2 2`、半像素平移同 Chrome（2026-11-30 overlay-drawing 后：常驻层由 Chrome 的 inspector_overlay 包画，数据来自 `highlights/flex.ts`，对照测试在 `overlay-drawing.conformance.test.ts`）；悬停层没有 flex 线，不涉及。
- 用户可感知：<待实测>；近看可见，dotted 的项分隔线最明显。
- 能否做、成本：能，十来行（估计）；但 `Shapes`（`tools.ts:42-67`）是 grid、容器查询、scroll-snap 共用的，改它要和 overlay-grid、overlay-others 卡协调；不进探针。
- 做错的代价：低。
- 推荐：做（初步，待实测确认），理由：成本低；Chrome 的容器查询叠加层也用这个画线函数（`inspector_overlay/highlight_container_query.ts:25, 34`）。
- 处理：<待定>（实测后定；可逆低成本，预计按推荐）
- 决定：

### 变换后的容器与项（rotate、skew 等）
- Chrome：<待实测>。源码：按任意四边形画，行与项的合并、撑满和 gap 都按四边形算（`inspector_overlay/highlight_flex_common.ts:651-698, 758-855`；前端单测 `highlight_flex_common.test.ts:160`「creates correct quads with transformed layout」）；斜线角度跟着行或容器转（`:554`）。
- 我们：常驻：按变换后的坐标（`borderBoxToTop`）给包，旋转容器与 Chrome 一致（2026-11-30 overlay-drawing 后：常驻层由 Chrome 的 inspector_overlay 包画，数据来自 `highlights/flex.ts`，对照测试在 `overlay-drawing.conformance.test.ts`）。
- 用户可感知：<待实测>；容器或它的祖先有 transform 时。
- 能否做、成本：能（估计）：在容器的局部坐标里算行、项、空白，再用 `localToViewport` / `mapPoints`（`core/frames/geometry.ts:155, 260`）映射成四边形；或移植前端的四边形函数（移植要按 DEV.md 跑 `pnpm licenses:update`，devtools-frontend 是 BSD-3-Clause）。约 50–80 行；不进探针。
- 做错的代价：低。
- 推荐：做（初步，待实测确认），排在分行之后。
- 处理：<待定>（实测后定）
- 决定：

### flex 项的认定（伪元素、匿名文本、display: contents、order）
- Chrome：<待实测>。项来自 C++ 端的布局结果，待对照源码。要测：`::before` / `::after` 项，容器里直接的文本（匿名项），`display: contents` 子元素的子元素，调过 `order` 的顺序。
- 我们：`highlights/flex.ts` 仍只看 `el.children`，跳过 absolute/fixed 和没有 client rect 的；已按 `order` 再按文档顺序排。`display: contents` 的子元素（其子元素才是 flex 项）、`::before`/`::after` 项、匿名文本项都还没有，这三类没画。
- 用户可感知：<待实测>。
- 能否做、成本：部分能（估计）。`display: contents` 往下找、按 `order` 排序、匿名文本项（用 Range 取文本矩形，主轴范围近似匿名块）约 30–50 行；伪元素项在页面 JS 里没有直接取其位置的接口（我们的 DOM 域对伪元素也直接报不支持，`dom.ts:73`），只能近似或放弃；不进探针。
- 做错的代价：低；Range 只读，不改页面。
- 推荐：实测后定，Chrome 画了的就跟；伪元素项若确实做不到，写进 limitations（初步）。
- 处理：<待定>（实测后定）
- 决定：

### flex 容器的认定与取的盒子
- Chrome：<待实测>。哪些算 flex 容器、`containerBorder` 和项框取哪个盒子，都由 C++ 端定，待对照源码。要测：`display: -webkit-box` / `-webkit-inline-box`；`display: flex` 却不生成 flex 容器的元素（如 `<img>`、`<input>`）；设了 `display: flex` 的 `<button>`、`<fieldset>`；容器有滚动条时容器框扣不扣滚动条；项有 `margin: auto` 时项框多大。
- 我们：`display` 含 `flex` 就算（`highlights/flex.ts`）；容器给内容盒，项给 margin 盒，与 Chrome 数据一致；`-webkit-box`、`<button>` 等未实测。
- 用户可感知：<待实测>。前端只给 `display` 为 `flex` / `inline-flex` 的元素显示徽章和 Layout 窗格条目（`front_end/core/sdk/CSSModel.ts:454`、`front_end/panels/elements/LayoutPane.ts:450`），容器认定的差别只有别的 CDP 客户端会碰到；滚动条和盒子的差别在前端里也看得到。
- 能否做、成本：能，各几行（估计）；扣滚动条可用 `clientWidth` / `clientHeight`（`DOM.getBoxModel` 是否也该扣另议）；不进探针。
- 做错的代价：低。
- 推荐：实测后定；容器认定的优先级低。
- 处理：<待定>（实测后定）
- 决定：

### 悬停高亮里的 flex 容器（HighlightConfig.flexContainerHighlightConfig）
- Chrome：<待实测>。源码：悬停高亮用和常驻层同一个 `drawLayoutFlexContainerHighlight` 画 flex 容器（`inspector_overlay/tool_highlight.ts:197-201`）。前端在 Elements 悬停节点和 inspect 模式下发 `all` 配置（`front_end/core/sdk/OverlayModel.ts:332, 348, 573, 622-651`：容器框 dashed、项 dotted、行 dashed，四种空白都给斜线加填充，颜色是紫色 `rgb(127 32 210)`，填充 0.3、斜线 0.8 的不透明度，`front_end/core/common/Color.ts:2440, 2456, 2458-2459`）；Styles 窗格悬停 `gap` 系、`justify-content`、`align-content`、`align-items` 时发对应的子集（`front_end/panels/elements/StylesSidebarPane.ts:167-180`，`OverlayModel.ts:695-782`）。
- 我们：`highlightNode` / `setInspectMode` 只画四个盒子和尺寸标签（`overlay.ts:160-184`），`flexContainerHighlightConfig` 整个被忽略。
- 用户可感知：<待实测>。Elements 面板里悬停任一 flex 容器都会触发，比常驻层常见得多。
- 能否做、成本：能（估计），复用常驻层的 flex 绘制；悬停层用 div 加 polygon（`overlay.ts:186-214`），常驻层用 SVG 字符串（`tools.ts:42-67`），要把 flex 绘制抽成两边都能用的形式，约 40–60 行，另加对照测试；不进探针。
- 做错的代价：低。
- 推荐：做，并入本卡（初步），理由：同一套绘制，又是用户最常看到的 flex 可视化。
- 处理：已拍板（并入本卡）
- 决定：并入本卡（用户 2026-11-30）

### 悬停高亮里的 flex 项（HighlightConfig.flexItemHighlightConfig）
- Chrome：<待实测>。源码：节点是 flex 项、又不是带非空容器配置的 flex 容器时才画（`inspector_overlay/tool_highlight.ts:209-223`）：从项（按 `boxSizing` 取内容盒或边框盒，`:217`）的主轴起点取 `baseSize` 长的框，`baseSizeBox` 填充或画斜线、`baseSizeBorder` 描边（`inspector_overlay/highlight_flex_common.ts:70-106`）；再从基准框末端的中点到项末端的中点画 1px 的线和 5px 的箭头，两点重合就不画（`:108-174`）。基准框的斜线角度按源码约为 -42.6° 而不是 -45°（`:101` 把弧度传给了按度数旋转的 `hatchFillPath`，`inspector_overlay/highlight_common.ts:66, 194`）。前端在 `all`（`front_end/core/sdk/OverlayModel.ts:653-664`）和 Styles 窗格悬停 `flex` / `flex-basis` / `flex-grow` / `flex-shrink`（flexibility，`:784-797`）时发。`baseSize`、`boxSizing` 由 C++ 端给，待对照源码。
- 我们：忽略（`overlay.ts:160-184`）。
- 用户可感知：<待实测>；悬停 flex 项时。
- 能否做、成本：部分能（估计）。`flex-basis` 是确定长度，或是 `auto` 而主轴的 `width` / `height` 是确定长度时，能从计算样式算出；由内容决定的基准尺寸（`flex-basis: content`，或 `auto` 配 `width: auto`）JS 拿不到，要临时改样式或克隆节点去量，页面能察觉（MutationObserver、自定义元素构造、图片加载）；不进探针。
- 做错的代价：只画算得出的部分：低；用改页面的办法去量：高（页面看得见的副作用）。
- 推荐：实测后定；初步：只做从计算样式算得出的部分，其余写进 limitations。
- 处理：待拍板（成本高、要取舍；实测后）
- 决定：并入本卡（用户 2026-11-30）

## 绘制层（overlay-drawing 交接，2026-11-30）

- flex 已由 Chrome 的 inspector_overlay 包绘制：`domains/overlay/highlights/flex.ts` 产出 Blink `flexInfo`（containerBorder、lines/itemBorder、isHorizontalFlow、isReverse、alignItemsStyle、mainGap、crossGap），与 `getHighlightObjectForTest` 实测一致（换行、column、rtl、竖排、负 margin、对齐错开的子项）。
- 未补：每项的 `baseline` 现在给 0（基线对齐标记画在子项顶端）；`display: contents` 的子项；交叉轴方向负 margin 让相邻两行 margin box 重叠时两行会被并成一行（审核发现，罕见）。
- 对照测试加在 `overlay-drawing.conformance.test.ts`。

## 进度

- 下一步：
  1. 定 Chrome 参考数据的取法（实测）：`Overlay.getHighlightObjectForTest` 对 flex 容器会不会返回 `flexInfo`（字段即 `inspector_overlay/highlight_flex_common.ts:19-41` 的 `containerBorder`、`lines[].itemBorder` / `baseline`、`isHorizontalFlow`、`isReverse`、`alignItemsStyle`、`mainGap`、`crossGap`），`Page.captureScreenshot` 会不会带上 Chrome 的叠加层；两者决定对照测试怎么写。
  2. 用基准版本的无头 CfT 跑测试页，逐条补「Chrome」「用户可感知」，把差异写成会失败的对照测试。
  3. 读同标签（159.0.8154.13）Chromium 的 C++ 端，补各处「待对照源码」：分行，项与容器的认定，项框和容器框取的盒子，`mainGap` / `crossGap`，`alignItemsStyle`，基线，`baseSize` / `boxSizing`。构建高亮数据的代码应在 `third_party/blink/renderer/core/inspector/` 下，待核实；本地没有。
  4. 请用户拍板两条「悬停高亮」是否并入本卡。
  5. 实现（实测后）：flex 绘制从 `tools.ts` 拆到自己的文件（如 `overlay/flex.ts`，新文件要跑 `node scripts/check-realms.ts --update`），免得和 overlay-grid 卡同改 `tools.ts`；建议顺序：线型 → 分行与两种分隔线 → 空白区与 gap → 变换 → 项与容器的认定 →（若并入）悬停。
- 卡住：无
- 已完成：读代码补全卡片：现状、协议字段对照、新差异、复现与验收方案（2026-11-30；未实测，尚无实现提交）
