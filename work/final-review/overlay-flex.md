# overlay-flex

- 目标：flex 常驻叠加层（`Overlay.setShowFlexOverlays`）与悬停高亮（`highlightNode` / `setInspectMode` 里的 flex 容器与 flex 项）的绘制与 Chrome 一致
- 验收：
  - 新增 `packages/devtools-anywhere/src/cdp-agent/domains/overlay/overlay-flex.conformance.test.ts`（建议名，flex 专用）全绿：几何对照 Chrome 的高亮数据，线型与斜线对照截图像素（取法见「复现与截图」）
  - 常驻层的几何、像素对照与「非 flex 元素、非元素节点跳过」已在 `overlay-drawing.conformance.test.ts`（overlay-drawing 卡建立），本卡在那里或新文件里补用例；`overlay-tools.conformance.test.ts` 已不含 flex
  - 悬停高亮（`overlay.ts` 的 Highlighter，盒子仍是 div/SVG）的 flex 部分另建对照。overlay-grid 卡（2026-11-30）已让悬停的 grid 由包画：Highlighter 把元素和配置交给第二个绘制层（`registerOverlay` 里的 `gridDrawing`，`OverlayDrawing(…, 'overlay-highlight-drawing', above=true)`，插在高亮层之后，用常驻模式的 `drawGridHighlight`）；flex 可在同一回调里按 `flexContainerHighlightConfig` 再推一条 `drawFlexContainerHighlight`，对照做法见 `overlay-grid.conformance.test.ts` 的 highlightNode 用例
- 状态：待最终审查
- 负责会话：overlay-flex（bold-roentgen-a4ff8d）
- 基准版本：159.0.8154.13（本次读码所据，devtools-frontend REVISION `3d485675`；实测开工时若前端已升级，按 README 改）
- 开始：2026-11-30　最后更新：2026-11-30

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
| `FlexNodeHighlightConfig.nodeId` | 是 | — | 支持：未知 id 报错同 Chrome（`overlay-tools.conformance.test.ts`）；校验与失败规则见 `tools.ts`（review-overlays 卡在改）；非元素跳过；非 flex 容器（含替换元素、SVG、progress，见 `highlights/common.ts` 的 `laysOutItems`）不画；并入的沙箱 iframe 里的节点由该 frame 的 agent 算、在页面上画（overlay-merged-frames 卡） |
| `containerBorder`（LineStyle） | dashed | all、gap 系、justify-content、align-content、align-items | 常驻：包画（数据 `highlights/flex.ts`）；悬停：同常驻，经 `highlights/flex-highlight.ts` |
| `lineSeparator`（LineStyle） | dashed | all、align-items | 常驻：原样转给包画；悬停：同常驻，经 `highlights/flex-highlight.ts` |
| `itemSeparator`（LineStyle） | dotted | all | 常驻：包画，画法同 Chrome；悬停：同常驻，经 `highlights/flex-highlight.ts` |
| `mainDistributedSpace`（BoxStyle） | 只给 hatchColor | all、justify-content | 常驻：原样转给包画；悬停：同常驻，经 `highlights/flex-highlight.ts` |
| `crossDistributedSpace`（BoxStyle） | 只给 hatchColor | all、align-content | 常驻：原样转给包画；悬停：同常驻，经 `highlights/flex-highlight.ts` |
| `rowGapSpace`（BoxStyle） | 不发 | all、gap、row-gap | 常驻：原样转给包画；悬停：同常驻，经 `highlights/flex-highlight.ts` |
| `columnGapSpace`（BoxStyle） | 不发 | all、gap、column-gap | 常驻：原样转给包画；悬停：同常驻，经 `highlights/flex-highlight.ts` |
| `crossAlignment`（LineStyle） | 不发 | align-items | 常驻：原样转给包画；悬停：同常驻，经 `highlights/flex-highlight.ts` |
| `FlexItemHighlightConfig.baseSizeBox`（BoxStyle） | 无此配置 | all、flexibility（都只给 hatchColor） | 悬停：包画（`flexItemHighlight` 给 baseSize 等数据） |
| `FlexItemHighlightConfig.baseSizeBorder`（LineStyle） | 无此配置 | all、flexibility（dotted） | 悬停：包画（`flexItemHighlight` 给 baseSize 等数据） |
| `FlexItemHighlightConfig.flexibilityArrow`（LineStyle） | 无此配置 | all、flexibility | 悬停：包画（`flexItemHighlight` 给 baseSize 等数据） |
| `LineStyle.color` | | | 支持（`a` 缺省为 1）；不给颜色就不画，同 Chrome（`inspector_overlay/highlight_common.ts:38`） |
| `LineStyle.pattern` | | | 常驻：包画，dashed `3 3`、dotted `2 2` 同 Chrome |
| `BoxStyle.fillColor` / `hatchColor` | | | 常驻、悬停：包画 |

`FlexItemHighlightConfig` 只在 `HighlightConfig` 里有，`setShowFlexOverlays` 的配置只含 `flexContainerHighlightConfig`（`Overlay.pdl:200`）。`HighlightConfig.flexContainerHighlightConfig` 与 `flexItemHighlightConfig` 现在都画（见下「悬停高亮里的 flex 容器 / flex 项」）。

## 差异

2026-11-30 本会话用基准版本无头 CfT（159.0.8154.13）实测：`Overlay.getHighlightObjectForTest` 对 flex 容器返回 `flexInfo`、对 flex 项返回 `flexItemInfo`；`highlightNode` 的叠加层能进 `page.screenshot`。对照测试 `overlay-flex.conformance.test.ts`（数据与悬停像素），常驻层的几何与像素仍在 `overlay-drawing.conformance.test.ts`。线型、剩余空间、gap、两种分隔线、交叉轴对齐线、变换后的容器：常驻层与悬停层都由 Chrome 的 inspector_overlay 包画，只要数据对就与 Chrome 一致，下面不再单列。

### flex 项的认定（伪元素、匿名文本、display: contents、order）
- Chrome（实测）：`display: contents` 子元素的子元素是项；成段文字是一个匿名项（宽度：不换行时为文字宽，换行时延伸到下一项；交叉轴按 line-height 计行高，默认 stretch 撑满行）；`::before` / `::after` 是项，按 `order` 排；反向主轴（`row-reverse` 等）时每行的项倒序列出。
- 我们：全部照做（`highlights/flex-items.ts`）。伪元素没有可量的盒子：取计算样式里的用值尺寸，挨着最近的项按 justify-content 的间距放，单行准确，换行时近似。
- 处理：已实现（5d0a80c8）；伪元素换行时的近似写进 limitations（1ed0206c）。
- 决定：按 Chrome 实测实现。

### 基线（lines[].baseline）
- Chrome（实测）：每项给整数基线，自该项 margin 盒块向起始边量起；第一段文字的字母基线（文字行盒顶 + 字体取整后的 ascent，再四舍五入）；竖排取中央基线；图片取底边；表单控件按内容盒居中；没有内容时由 border 盒合成；`last baseline` 从块向末端量；column 方向一律 0。
- 我们：照此推算（行盒用 Range，ascent 用 OffscreenCanvas 的 `measureText`），对照测试全部一致。页面没有直接取基线的接口，只能推算：写进 limitations（1ed0206c）。
- 处理：已实现（5d0a80c8）。
- 决定：按 Chrome 实测实现。

### 行分隔与分行
- Chrome（实测）：项的 margin 盒沿主轴首尾相接，负 margin 也一样；交叉轴负 margin 让两行重叠时仍是两行。
- 我们：原来要求「主轴回退且交叉轴越过当前行」才换行，交叉轴负 margin 重叠时两行被并成一行；改为主轴回退即换行（5d0a80c8）。
- 决定：按 Chrome 实测实现。

### flex 容器的认定与取的盒子
- Chrome（实测）：`-webkit-box` 不是；`display: flex` 的 `img`、`input`、`fieldset` 不是；`<button style="display:flex">` 是，项是它的子元素；经典滚动条：Blink 的内容盒扣掉滚动条条带（`layout_box.cc` 的 PhysicalContractedBoxRect，显示滚动条后实测；早先「不缩小」的结论是测试浏览器隐藏滚动条所致）；`margin: auto` 的项框占满剩余空间（计算样式给的就是用值）；`<select style="display:flex">` 是容器，唯一的项在它的 UA shadow 树里。
- 我们：除 `<select>` 外一致（e84f8867）；`<select>` 的项页面拿不到，画出容器、没有项，写进 limitations（1ed0206c）。
- 决定：按 Chrome 实测实现；`<select>` 做不到。

### 悬停高亮里的 flex 容器（HighlightConfig.flexContainerHighlightConfig）
- Chrome（实测）：与常驻层同一画法，画在盒子之上。
- 我们：Highlighter 把元素、配置和盒模型交给 `highlights/flex-highlight.ts`，由统一悬停绘制层（包的 highlight 叠加层）以 `drawHighlight` 画在高亮层之上；隐藏、换目标、改画矩形时去掉。DevTools 悬停（`all`）配置下与 Chrome 截图逐像素对照，差异 0–34 像素（60a448dd）。
- 决定：并入本卡（用户 2026-11-30）。

### 悬停高亮里的 flex 项（HighlightConfig.flexItemHighlightConfig）
- Chrome（实测）：`baseSize` 取 `flex-basis` 的 px 计算值，`auto` 时取主轴 `width` / `height` 的 px 计算值，不受 min/max 与伸缩影响；百分比、`calc` 含百分比、`content`、`fit-content`、`max-content` 等由内容决定的，整个给 `{}`（不画）；`boxSizing` 随 `box-sizing`；既是容器又带容器配置时不画项。
- 我们：照此实现（`computedStyleMap` 取计算值，不改页面），原先担心的「要改样式去量」不需要：Chrome 自己对内容决定的情况也不画（60a448dd）。
- 决定：并入本卡（用户 2026-11-30）；无需拍板。

## 进度

- 下一步：用户最终审查。
- 审查返工（2026-12-01，review-geometry-grid-flex 卡，60f14240）：列方向 `::before/::after` 对齐与基线、zoom 下的基线与 baseSize、滚动的 content-box 项、替换元素/SVG/progress 的认定、按需算基线、分 realm 量字体，均已实测并修；gap 判定不改（Chrome 给未缩放值，百分比给裸数，含百分比的 calc 给 0）。meter、details 的项在 UA shadow 树里，记 limitations。
- 卡住：无
- 复审（2026-11-30）：正确性、生命周期与 Chrome 对照、文档与提交三个角度。返工 4d332545、6adcb6ef、72ebedac（第二轮复审的三点；测试通过，未再派审）（flat tree／shadow DOM、项按布局位置不含自身 transform 与 relative 偏移、单行只有一行、scale(0) 容器、字体度量缓存）、add5f42b（文档）。未改、原来就有的：元素被移除后高亮层（盒子与 flex 层）停在原处直到下次高亮；页面删掉高亮的 div 层后重建时，盒子层会排到 flex iframe 之后（同 z-index，盒子盖住 flex 线），正常路径不触发。
- 滚动条：容器框按 offset/client 尺寸扣掉经典滚动条（clientLeft 超出左边框的部分在左，其余在右，横向在底），有显示滚动条的对照测试（普通、rtl、both-edges gutter）；scroll-snap 顺序用例的 flex 容器不再用 `overflow: hidden` 绕开。
- 合并（2026-11-30）：按主会话要求 rebase 到 dev/0.6.0（含 overlay-grid、overlay-top-layer、overlay-container-query、overlay-scroll-snap）。悬停的 flex 部分不再单独开 iframe：并入 `registerOverlay` 里统一的悬停绘制层（`overlay-highlight-drawing`，`RANK.highlightDrawing`），该层改跑包的 highlight 叠加层（`OverlayDrawing` 末参 `'highlight'`），grid、容器框的调用照旧转给同一份代码，flex 以 `drawHighlight` 排在 grid 之后。
- 已完成：实测与对照测试（overlay-flex.conformance.test.ts）；5d0a80c8 项与基线；60a448dd 悬停里的 flex；e84f8867 容器认定；1ed0206c limitations；9836fa46 CHANGELOG 与 roadmap。
