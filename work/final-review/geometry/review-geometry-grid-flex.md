# review-geometry-grid-flex

- 目标：修掉 2026-12-01 多角度审查在盒模型几何（dom-box-model-zoom、dom-text-quads-transformed）与 grid、flex 叠加层代码里发现的问题
- 验收：下列各条按实测处理完（修复配对照测试，或写进 limitations/roadmap，或判定不改并写明依据）；相关测试、lint、typecheck 通过
- 状态：待最终审查
- 负责会话：review-geometry（local_569a10ac 派出的子会话，worktree review-geometry-9eb149）
- 基准版本：159.0.8154.13
- 开始：2026-12-01　最后更新：2026-12-01

## 审查发现：盒模型几何

行号以 dev/0.6.0 的 cd499fef 为准。

### 中
G1. CHANGELOG 中英文第 24 行称「Elements 面板悬停变换容器里的文本，会在画出的位置高亮」，但 `domains/overlay/overlay.ts:712` 遇到文本节点改高亮父元素，不走 `contentQuads`。删掉这句（卡片同），或按 Chrome 实测实现文本节点高亮。

### 低
G2. 并入沙箱 frame 内再嵌带 zoom 的同源 iframe：`domains/dom/merged.ts:286-290` 平移多除一层；remote 高亮用报告值，缩小 k2 倍（`overlay.ts:577-590`）。
G3. `core/frames/geometry.ts:215` 补滚动偏移沿 light 树，应沿扁平树；走到根仍没遇到 container 时不减。44af84e5 提交正文说法不准（只能记在卡片里）。
G4. `geometry.ts:697` 只校验 `transform`，没校验 `translate`/`rotate`/`scale` 的 `!important`，会旋转两次。
G5. `domains/dom/box-model.ts:66-79` 3D 下 zoom 取整校正平移在元素平面而非 container 平面。需实测。
G6. `geometry.ts:283-285` frameContentToViewport 没有取整校正与校验兜底。需实测。
G7. `geometry.ts:65-72,223` containsFixed：preserve-3d/offset-path 祖先、包含块在 offsetParent 之上、自身 zoom 的 absolute。先实测 offsetParent/offsetLeft。
G8. `geometry.ts:762` unmapRects 接近 45° 病态，阈值提到约 0.05。需实测。
G9. 两张卡片里的提交号是 worktree 旧哈希，换成 dev/0.6.0 上的；`dom-box-model-zoom.md:52,58` 「44 例、2 例 todo」已过时（现 46 例）。
G10（原有问题）. `domains/dom/dom.ts:761-775` 没有布局对象的节点（display:none/contents、空文本）`getBoxModel` 返回全零、`getContentQuads` 返回 []，Chrome 应报错。实测后处理。

## 审查发现：grid、flex

### 中
F1. subgrid 用 `getBoundingClientRect` 推算在父网格里的位置（`grid-layout.ts:594-605,567,409-411`），父网格滚动、zoom、transform 时错；建议经 `borderBoxToTop` 与 `pm.m.inverse()` 换算，加回 scroll，并传宽高。
F2. flex 的 `mainGap`/`crossGap` 直接 `parseFloat` 计算值（`flex.ts:181,321`），百分比、calc 错；用 grid 的 `gapOf`。
F3. `flex.ts:93-108` `exactSize` 用计算值覆盖实测尺寸，content-box 滚动容器项宽一条滚动条；和 `placed` 差超 1px 时退回。需实测（显示滚动条的测试启动方式见 scroll-snap 测试）。
F4. Firefox 下 grid 每帧走 `declaredTemplate` 全规则匹配（`grid-layout.ts:443-447`），没缓存；沿用 `authoredOf` 的缓存。

### 低
F5. 列方向 flex 的 `crossSign` 正负号反（`flex.ts:154-156`），影响 `::before/::after` 的 `align-self: flex-start/end`。
F6. zoom 下 `mainGap`、`crossGap`、`baseline`、`baseSize` 没乘 zoom。需实测。
F7. `flex-items.ts:87-108` 字体度量固定用顶层 OffscreenCanvas 与 `document.fonts`（30a24252 记为有意）；按 `realmOf(node)` 分 realm 量与缓存，同步 `scripts/check-realms.json`。
F8. `flex.ts:197-199` 每帧为每项算基线，多半白算；仅在配置需要时算（注意对照测试比较完整数据）。
F9. grid 扣滚动条没处理左侧槽（`grid-layout.ts:421-430,469`），沿用 flex 的 `barLeft`。需实测。
F10. grid 没排除替换元素与 fieldset（`grid-layout.ts:402`）；flex 名单缺 svg、details。需实测。
F11. subgrid 父网格取 `el.parentElement`（`grid-layout.ts:585`），用 flex 的 `layoutParent`（扁平树、跳过 contents）。
F12. `overlay.ts:365-369` 旧字段 `cssGridColor` 省略 `a` 时应按 1。
F13. 轨道尺寸标签：简写用 `var()` 时取错声明值（`declared.ts:42-45`）；`authoredCache` 键不含声明值（`grid-layout.ts:172-186`）。
F14. `tools.ts` 的 `dataOf`/`draw` 单个条目抛错会停掉整个 rAF 循环。注意：review-overlays 卡也要改这一处（缺配置校验），以那张卡为准做「单条目 catch」，本卡不改 `tools.ts`。
F15. `work/final-review/overlay/overlay-flex.md` 协议字段对照表过时（悬停「忽略」、merged「跳过」、行号）；卡片提交号换成 dev/0.6.0 上的。
F16（属 merged-frames，需实测）. `merged.ts:150` 只缩放 baseline，没缩放 mainGap/crossGap/baseSize：由 review-frames-drawing 卡处理，本卡不改。

## 处理结果

实测均用无头 Chrome for Testing 159.0.8154.13（`getHighlightObjectForTest`、`getGridHighlightObjectsForTest`、`DOM.getBoxModel`/`getContentQuads`）。对照测试：`overlay-flex.conformance.test.ts`、`overlay-grid.conformance.test.ts`、新建的 `dom/box-model-edges.conformance.test.ts`；修复前在旧代码上跑过，新增用例均失败。

- G1：删掉 CHANGELOG 两语那句（87d45d03）。文本节点悬停高亮的实测与实现另开卡 `work/overlay-text-highlight.md`（不在本卡边界内：`overlay.ts` 的 Highlighter）。
- G2：属 `dom/merged.ts` 与 `overlay.ts` 的 merged 高亮，在 review-frames-drawing 卡的范围内，已把条目发给该会话（2026-12-01），本卡不改。
- G3：改为沿扁平树累加滚动偏移，走不到 offsetParent 时不减（49b0c0b1）；用例 g3（slot 在 shadow 树滚动容器里）。44af84e5 提交正文的说法不准，只记在此。
- G4：`!important` 的 translate/rotate/scale 用动画里的逆变换抵消，非 HTML 祖先带百分比平移时放弃（49b0c0b1、9f76b608）；用例 g4。
- G5：实测「元素平面」的牛顿校正与 Chrome 在半像素内（用例 g5b），判定不改；实测中查出另一处真问题：offsetParent 的 perspective 被套到隔了一层非 preserve-3d 元素的后代上，已改为只穿过 preserve-3d（49b0c0b1，用例 g5）。
- G6：iframe 在 zoom 1.3、旋转祖先、小数偏移下与 Chrome 在半像素内（用例 g6-in），判定不改。
- G7：`preserve-3d`、`offset-path` 算 fixed 的包含块；带 zoom 的 fixed/absolute 其 offsetParent 不是包含块时，沿扁平树找真包含块（跳过 display:contents、表格部件与 body 不改向，SVG 包含块放弃映射）（49b0c0b1、9f76b608）；用例 g7a、g7c、g7d。`offset-path` 让元素按路径移动，映射没跟上：用例 g7b 标 todo，记 roadmap「Boxes moved by offset-path」。
- G8：44.7° 下 `unmapRects` 与 Chrome 在半像素内（用例 g8），阈值不改。
- G9：两张卡的提交号换成 dev/0.6.0 上的哈希，「44 例、2 例 todo」改为现 46 例全过。
- G10：无盒子的 HTML 元素与不可见文本 `getBoxModel` 报「Could not compute box model.」，`display: contents` 元素的 `getContentQuads` 给它包含的内容（49b0c0b1）；SVG `<defs>` 里的元素 Chrome 仍有盒模型，可见文本节点 Chrome 给行盒并集的盒模型，均照做（9f76b608）。
- F1、F11：子网格按 `borderBoxToTop` 映射进父网格、加回父的滚动、父布局用未变换尺寸、zoom 换算；父网格取 `layoutParent`（扁平树、跳过 contents），网格项也走扁平树（8dc7c705、357a736b）；用例 zs、scs、cs、ss。
- F2：判定不改：Chrome 的 mainGap/crossGap 是计算值的数字（`10%` 给 10，含百分比的 calc 给 0，`2em` 给 32），`parseFloat` 正好如此；改用 `gapOf` 反而不一致。用例 gaps、gaps2。
- F3：计算尺寸与实测差超 1px 时退回实测（60f14240）；滚动条用例 s3。
- F4、F13：声明值缓存（键含计算值与 style 属性，1 秒后重读），Firefox 的声明模板也走它；`var()` 简写所在的声明胜出并给空（8dc7c705）；用例 vt、cached。
- F5：列方向 crossSign 反号已改；伪元素的 `flex-end` 计算值读出来是 `flow-end`（实测），一并认（60f14240）；用例 col、colrtl。
- F6：baseline 与 baseSize 乘 zoom（基线在内容盒取整后加缩放后的边框内边距，实测）；gap 不乘（Chrome 给未缩放值）（60f14240）；用例 zoomed、zbasis、zwidth。另实测列方向的 baseline 不是 0，按实测规律实现（用例 colb、colbr、colbw、colv、colvr）。
- F7：字体度量按 realm 用各自的 OffscreenCanvas 与 `document.fonts`、按 realm 缓存，`check-realms.json` 降为 0（60f14240）。
- F8：只在配置有 `crossAlignment` 颜色时算基线（包只在这时读）；没有时给 0，画出来一样（60f14240）。
- F9：左侧滚动槽（both-edges）计入起始内边距（8dc7c705）；用例 s0–s2。
- F10：实测：替换元素、SVG、progress、audio、frameset 不是 flex/grid 容器；select 是 flex 不是 grid；fieldset 对常驻 grid 是、对悬停不是；meter、details、button、legend 是（`common.ts` 的 `laysOutItems`）（60f14240、8dc7c705）。meter、details 的项在 UA shadow 树里，记 limitations。
- F12：`cssGridColor` 缺 alpha 按 1（8dc7c705）；用例 center。
- F14：未改 `tools.ts`，以 review-overlays 卡为准。
- F15：overlay-flex 卡协议字段对照表与提交号已更新。
- F16：未改 `overlay/merged.ts`；把实测结论（gap 不缩放、baseSize 与 baseline 缩放）发给 review-frames-drawing 会话。

范围外发现：
- `writing-mode: vertical-rl` 的显示滚动条的 grid 滚动容器，行内轴位置比 Chrome 少 15px（原来就有）：写进 overlay-grid 卡。
- 文本节点悬停高亮：新卡 `work/overlay-text-highlight.md`。
- review-overlays 卡转来（2026-12-01，未实测）：CSS zoom 大于 1 时 client 盒先除以 zoom 再取整（element.cc:2658-2697），`flex.ts`、`grid-layout.ts` 用 offset/client 差值算滚动条宽度，可能差 1 像素；scroll-snap 已在 33186a00 修（取最接近参考宽度的整像素）。待实测 zoom 下显示滚动条的 flex、grid 容器，之后决定改不改。

## 进度

- 下一步：用户最终审查
- 卡住：无
- 已完成：认领（798e3500）；flex（60f14240）、grid（8dc7c705）、盒模型（49b0c0b1）、文档（87d45d03）；多角度复审（正确性与边界、测试对照 Chrome、文档与提交）后返工（9f76b608、357a736b、6b2dab6d）并复审。相关对照测试全过：overlay-flex 45、overlay-grid 7、box-model-edges 11（1 例 todo：offset-path）、box-model 28、box-model-zoom 46、dom 28、frame-geometry 17、dom-iframe-shadow 4；lint、typecheck 通过；探针没改。内容去处：CHANGELOG 两语、limitations（meter、details 的 flex 项）、roadmap（offset-path）、各提交正文、四张 final-review 卡。
