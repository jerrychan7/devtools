# 叠加层绘制路线

- 目标：采用路线 B（用户 2026-11-30），把 inspector_overlay 包接进页面，作为所有叠加层的绘制层；现有 grid、flex 常驻叠加层改由它画，输出与现在相同或更接近 Chrome。原目标：定叠加层绘制路线。路线 A 是照 Chrome 的绘制代码移植，自己画；路线 B 是在页面里原样运行 devtools-frontend 的 inspector_overlay 包，我们只算几何数据
- 验收：用户在本卡「实测结果」的「结论」一条上拍板；拍板前不改仓库代码
- 负责会话：叠加层绘制路线调研
- 基准版本：159.0.8154.13
- 开始：2026-11-30　最后更新：2026-11-30

## 复现与截图

原型放在仓库外的临时目录，用完已删，只记步骤。截图不入库。

- 测试页：一个 3×2 的 grid（三列 100px 1fr 120px，两行 60px 80px，gap 10px 20px，带 grid-template-areas），加一个 flex（space-between、wrap、gap 12px，6 个子项）。页面和资源都由本地 node 服务器发出，响应头带 CSP：`default-src 'none'; script-src 'self'; style-src 'self'`。
- Chrome 截图：在 puppeteer-core 里启动基准版本的 Chrome for Testing（无头，900×700，DSF 取 1 和 2），调 `Overlay.setShowGridOverlays` 和 `Overlay.setShowFlexOverlays`，再调 `Page.captureScreenshot`。
- 我们的截图：
  1. 取几何数据：grid 用 `Overlay.getGridHighlightObjectsForTest` 的 `highlights.gridHighlights[0]`，flex 用 `Overlay.getHighlightObjectForTest` 的 `highlight.flexInfo[0]`。
  2. 改配置：把两份数据里的配置换成第一步用的那份，颜色写成 `rgba(r, g, b, a)` 字符串；删掉 `negative*LineNumberPositions`。
  3. 清掉 Chrome 自己的叠加层，在页面里插一个 iframe（about:blank，`position:fixed; inset:0; pointer-events:none; z-index` 取最大值）。
  4. 加载包：用一个 `script-src 'self'` 放行的脚本，把 `out/Anywhere/resources/inspector_overlay/main.js` 包成 `function(win){ with(win){ <main.js> } }`，再以 iframe 的 window 调用。这样包里的 `window`、`document`、`CSSStyleSheet` 都落到 iframe 那一侧。
  5. 依次 dispatch：`['setPlatform','mac']`、`['setOverlay','persistent']`、`['reset', resetData]`、`['drawGridHighlight', grid]`、`['drawFlexContainerHighlight', flex]`。
  6. 截图后在空白页上逐像素比对。

## 协议字段对照

本卡不涉及 CDP 命令的实现，不填。

## 实测结果

标注说明：「实测」指上面的原型在基准版本无头 Chrome for Testing 里跑出的结果；「读码」指读 `devtools-frontend.ignore/devtools-frontend/`（REVISION 3d48567）的源码。

### 1. 包怎么拿（读码＋文件）
- 产物：`devtools-frontend.ignore/devtools-frontend/out/Anywhere/resources/inspector_overlay/main.js`，85715 字节（原始字节），已 minify。CSS 以字符串形式内嵌，加载时用 `new CSSStyleSheet().replaceSync` 注入。
- 产物可能是旧的：文件修改时间是 10-31，检出提交 3d48567 的日期是 11-17。正式接入时要按当前检出重新构建。
- 构建：`inspector_overlay/BUILD.gn` 里的 `bundle("build_inspector_overlay")`。它用 esbuild，格式 iife，`global_name = "InspectorOverlay"`，`max_size = 90000`。我们的 `packages/devtools-frontend/scripts/build.ts:251` 跑的 `autoninja -C out/Anywhere generate_devtools_grd` 已经顺带产出它，不需要另加构建步骤。
- 入口：包加载后在全局挂一个 `window.dispatch([name, arg])`（`main.ts:83-107`）。
  - 先发 `setPlatform`，再发 `setOverlay('highlight'|'persistent'|'sourceOrder'|…)`。
  - 其余消息转给当前叠加层的同名方法（`common.ts:144`）。
  - `reset(resetData)` 的参数是 `{viewportSize, viewportSizeForMediaQueries, deviceScaleFactor, pageScaleFactor, pageZoomFactor, emulationScaleFactor, scrollX, scrollY}`，用来定画布大小和 DSF（`common.ts:105-135`）。
  - 常驻叠加层（persistent）有这些方法：`drawGridHighlight`、`drawFlexContainerHighlight`、`drawScrollSnapHighlight`、`drawContainerQueryHighlight`、`drawIsolatedElementHighlight`（`tool_persistent.ts`）。
  - 悬停高亮是 `setOverlay('highlight')` 后调 `drawHighlight({paths, elementInfo, gridInfo, flexInfo, …})`，样例见 `inspector_overlay/debug/*.html`。
- 输入格式：Blink `inspector_highlight.cc` 产出的 JSON。路径是 `["M",x,y,"L",…,"Z"]` 这种扁平数组，坐标是视口 CSS px。每份数据都带自己的 `gridHighlightConfig` 或 `flexContainerHighlightConfig`，颜色是 `rgba()` 字符串。
- 回传：包会调 `window.InspectorOverlayHost.send(...)`，只用在 paused 叠加层、截图叠加层和 isolated element 的拖拽三处。grid、flex 以及悬停高亮都用不到它。

### 2. 普通页面里能否跑（实测）
- 能跑。包在 iframe 里按上面的方式运行，grid 和 flex 都画出来了，肉眼看与 Chrome 一致：线号、区域名、轨道尺寸标签、gap 斜线、延长线、flex 的虚线框和分布空间斜线都对得上。
- 逐像素比对（900×700，Chrome 叠加层本身覆盖 23898 像素）：
  - DSF=1：`diffPx 7788, diffOver32 38`。
  - DSF=2：`diffPx 21210, diffOver32 0`。
  - 差异都是通道值差不超过 32 的抗锯齿级别。
- 有个坑：`getGridHighlightObjectsForTest` 用的是测试专用配置。它的颜色全是透明，`showLineNames` 和 `showNegativeLineNumbers` 都是 true，还会给出负线号的位置。所以必须换成实际配置；不显示负线号时要删掉那两个字段。给空数组会让包抛异常（实测）。由此推断：Blink 在配置关闭某项时直接不输出对应字段，这一点待对照 Blink 源码确认。
- 不能用 shadow root 代替 iframe（读码）。包直接改它所在文档的 `body` 和 `document.adoptedStyleSheets`，`uninstall` 时还会把 `body.innerHTML` 清空（`tool_persistent.ts:100`）。所以它需要一个独占的文档，只能放在 iframe 里。

### 3. 阻碍
- CSP 为 script-src 'self'、style-src 'self'、default-src 'none' 时（实测）：能运行，没有任何违规报告。
  - 包的样式全是 constructable stylesheet 加 CSSOM 的 `.style`，不受 style-src 限制。
  - about:blank 的 iframe 在 default-src 'none' 下也没被拦。
  - 前提是包和我们其他按需产物一样，从页面放行的来源以脚本加载；`with` 包装要在构建时完成，不能靠 eval。
- Trusted Types（`require-trusted-types-for 'script'`）（实测）：失败。about:blank 的 iframe 继承了页面的 CSP，`reset` 里的 `innerHTML = ''` 被拦下，报错原文为「This document requires 'TrustedHTML' assignment」。源码里有 9 处 `innerHTML = ''`（读码）。构建时把它们替换成 `replaceChildren()` 就能解决；这是对上游代码的小补丁。
- 对 window/document 的假设（读码）：
  - 包以为自己独占整个文档，画布是全屏的 `.fill`（position:absolute; inset:0）。
  - DSF 不取 `devicePixelRatio`，由 `reset` 传入；DSF=2 实测正确。
  - `InspectorOverlayHost` 在 grid、flex 和悬停高亮里用不到；如需要，可以挂一个空实现。
- 与页面样式的隔离：iframe 是独立文档，页面的 CSS 进不去（实测：页面的 adoptedStyleSheets 仍是 0 个，iframe 里有 4 个）。iframe 元素本身仍可能被页面的 `iframe{display:none!important}` 之类规则打中（读码推断，未实测），要用内联 `!important` 或放进我们自己的 shadow root 来防。
- 跨 iframe：判据未覆盖，本轮没有实测。按设计，坐标都是顶层视口坐标，子 frame 的元素要由我们换算到顶层后，交给顶层唯一的这个叠加层 iframe。
- 性能（实测）：每帧 reset、grid 重画、flex 重画合计约 1.3–1.7 ms（DSF 1/2 下各跑 100 次取均值，含 DOM 标签重建）。几何数据的计算不在这个数里。

### 4. 我们要算的数据（读码＋实测字段）
- gridInfo 的字段（实测 key）：`rotationAngle, writingMode, columnTrackSizes, rowTrackSizes, rows, rowGaps, columns, columnGaps, positive/negative*LineNumberPositions, areaNames, row/columnLineNameOffsets, gridBorder, gridHighlightConfig, isPrimaryGrid`。
- flexInfo 的字段（实测 key）：`containerBorder, lines[[{itemBorder, baseline}]], isHorizontalFlow, isReverse, alignItemsStyle, mainGap, crossGap, flexContainerHighlightConfig`。
- 页面 JS 能算的部分：
  - 轨道边与 gap：由 resolved `grid-template-*`、`gap` 和内容盒推出。这是我们现在 `tools.ts` 已在做的事。
  - authoredSize：来自声明值。
  - 区域名：来自 `grid-template-areas`。
  - 正线号的位置。
  - flex 的 lines 与 itemBorder：由子项 `getBoundingClientRect` 按主轴分行；baseline 不精确。
  - writingMode、rotationAngle：在仅 2D 变换时能算。
- 页面 JS 算不准或算不了的部分：
  - 负线号与线名：要求出显式网格的大小，需从声明值展开 `repeat()`，`auto-fill` 只能近似。这是已知的主要成本，见 `overlay-grid.md`。
  - subgrid、masonry 的轨道。
  - 复杂变换下的四边形：可以用 `DOMMatrix` 近似。
  - flex 子项的真实 baseline。
- 结论：这些难点两条路线都要面对，与选哪条绘制路线无关。路线 B 省掉的只是绘制本身。

### 5. 结论
- 判断：可行。在严格 CSP 下 grid 和 flex 都已实测与 Chrome 一致；Trusted Types 页面需要打一个构建期补丁。
- 路线 B 的成本（估计）：
  1. 构建：取 main.js，做 `with` 包装，把 `innerHTML` 补丁成 `replaceChildren()`，作为按需产物发布，不进探针。几十行。
  2. 运行时：管理叠加层 iframe，dispatch 封装，各 frame 坐标换算到顶层。约 150–250 行。
  3. 把现有 `overlay.ts`、`tools.ts` 的 SVG 绘制换成输出 Blink 格式的数据。计算部分可复用。
  4. 更新 THIRD_PARTY_LICENSES。
  - 体积：约 86 KB 原始字节，只在开叠加层时加载。
- 路线 A：移植标签排版（`css_grid_label_helpers.ts`）就估计要 300–500 行。flex、scroll-snap、容器查询、悬停高亮的提示框都还要各自移植，以后 Chrome 改画法时也要手工跟进。
- 推荐路线 B，理由：
  - 绘制与 Chrome 同源，像素级一致；跟随前端升级就能得到新画法。
  - 我们只维护「算 Blink 那半」的数据，而这部分是两条路线都必须做的。
  - 风险：包的 dispatch 接口不是公开 API，前端升级时可能改动，要靠对照测试锁住；需要 TT 补丁。
- 处理：已拍板
- 决定：采用路线 B（用户 2026-11-30）

## 进度

- 下一步：实现路线 B。先确认三件事：跨 iframe 坐标换算、`iframe{display:none}` 一类页面样式的防护、按当前检出重建的 main.js 的体积与 dispatch 接口。
- 卡住：无
- 已完成：路线 B 的原型实测（原型已删）；用户拍板采用 B
