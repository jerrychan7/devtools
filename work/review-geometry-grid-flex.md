# review-geometry-grid-flex

- 目标：修掉 2026-12-01 多角度审查在盒模型几何（dom-box-model-zoom、dom-text-quads-transformed）与 grid、flex 叠加层代码里发现的问题
- 验收：下列各条按实测处理完（修复配对照测试，或写进 limitations/roadmap，或判定不改并写明依据）；相关测试、lint、typecheck 通过
- 状态：进行中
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
F15. `work/final-review/overlay-flex.md` 协议字段对照表过时（悬停「忽略」、merged「跳过」、行号）；卡片提交号换成 dev/0.6.0 上的。
F16（属 merged-frames，需实测）. `merged.ts:150` 只缩放 baseline，没缩放 mainGap/crossGap/baseSize：由 review-frames-drawing 卡处理，本卡不改。

## 进度

- 下一步：逐条实测、写会失败的对照测试、修复
- 卡住：无
- 已完成：无
