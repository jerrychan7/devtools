# 叠加层绘制路线

- 目标：采用路线 B（用户 2026-11-30），把 inspector_overlay 包接进页面，作为所有叠加层的绘制层；现有 grid、flex 常驻叠加层改由它画，输出与现在相同或更接近 Chrome。原目标：定叠加层绘制路线。路线 A 是照 Chrome 的绘制代码移植，自己画；路线 B 是在页面里原样运行 devtools-frontend 的 inspector_overlay 包，我们只算几何数据
- 验收：用户在本卡「实测结果」的「结论」一条上拍板；拍板前不改仓库代码
- 状态：待最终审查（已合入 dev/0.6.0，2026-11-30）
- 负责会话：叠加层绘制层实现（overlay-drawing-949e84）；调研由「叠加层绘制路线调研」完成
- 基准版本：159.0.8154.13（前端 REVISION 3d48567）
- 开始：2026-11-30　最后更新：2026-12-01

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

## 实现方案（本会话，2026-11-30）

### 三件前置的确认
- main.js 的体积与 dispatch 接口（实测＋读码）：按当前检出（3d48567）重建，`autoninja -C out/Anywhere inspector_overlay:build_inspector_overlay`，产物 78976 字节（原始字节），比调研时那份旧构建小。dispatch 接口与原型一致：`window.dispatch([name, arg])`，`setPlatform`、`setOverlay` 由入口处理，其余转给当前叠加层的同名方法（`main.ts:83-107`）。`innerHTML` 只有 9 处 `innerHTML = ''`，没有其他 HTML 注入。
  - 包的各叠加层在构造时拿 `window`，但 `CSSStyleSheet`、`document.adoptedStyleSheets`（`common.ts:96-104、234`）等是自由变量，所以必须让它们落到 iframe 那一侧。
- 跨 iframe 坐标：包画在顶层视口坐标里。几何按元素自己的 border box 局部坐标算，再乘「局部 → 本 frame 视口」（`localToViewport`，无变换祖先时取 `getBoundingClientRect` 平移）和「本 frame 视口 → 顶层视口」（`frameToTop`）两个矩阵，与 `DOM.getBoxModel` 用同一套换算（`core/frames/geometry.ts`）。叠加层 iframe 只在顶层放一个。
- 页面样式的防护：叠加层 iframe 的每个布局相关属性都写成内联 `!important`（内联的 important 声明在层叠里压过页面样式表的 important 声明，包括 `@layer` 里的），并设 `color-scheme: normal`，避免深色页面下 iframe 画布变成不透明底色。由对照测试覆盖 `iframe{display:none!important}` 和深色页面。

### 结构
- 产物：前端构建（`packages/devtools-frontend/scripts/build.ts`）顺带把 `out/Anywhere/resources/inspector_overlay/main.js` 原样复制到 `packages/devtools-anywhere/src/cdp-agent/domains/overlay/inspector-overlay/main.js` 并记下 REVISION，随仓库提交（同 `css/user-agent/html.css` 的做法：devtools-anywhere 的构建不依赖前端构建）。
- devtools-anywhere 构建时（`scripts/inspector-overlay.ts`）把它做成按需加载的 `dist/inspector-overlay.js`（ESM，同 `accessibility.js` 的加载方式）：
  - ESM 是严格模式，不能用 `with`；改为用 acorn 找出包里引用的所有自由标识符，作为外层函数的形参，调用时传 iframe 窗口上的同名属性。效果同 `with(win)`。
  - `X.innerHTML = ''` 换成 `X.replaceChildren()`（Trusted Types）；包里出现其他 HTML 注入写法时构建失败。
- 运行时（`domains/overlay/drawing.ts`）：管理顶层唯一的叠加层 iframe，加载包，每帧 `reset` 后按顺序 dispatch；页面把 iframe 移走或重载时重建。
- 几何（`domains/overlay/highlights/` 下按工具分文件）：grid、flex 输出 Blink `inspector_highlight.cc` 格式的数据（字段对照下方「实测：Blink 的数据格式」）。后续卡片在这里补字段。

### 实测：Blink 的数据格式（`Overlay.getGridHighlightObjectsForTest`、`getHighlightObjectForTest`，基准版本）
- grid：`gridBorder` 是轨道总范围（含对齐偏移，不是内容盒）的矩形路径 `M tl L tr L br L bl Z`；`rows` 每条轨道两条边，起边从左到右、止边从右到左；`columns` 同理，起边从上到下、止边从下到上；`rowGaps`、`columnGaps` 每对相邻轨道间一个矩形，gap 为 0 也输出；`areaNames` 等无内容时是空对象/空数组。
- flex：`containerBorder` 是内容盒；`lines` 按行分组，每项 `itemBorder` 是外边距盒（交叉轴方向被拉伸时取拉伸后的大小），绝对定位子项不算；另有 `isHorizontalFlow`、`isReverse`、`alignItemsStyle`、`mainGap`、`crossGap`、每项 `baseline`。

## 进度

- 下一步：等用户最终审查
- 卡住：无
- 已完成：路线 B 的原型实测（原型已删）；用户拍板采用 B；三件前置已确认（见「实现方案」）。实现（dev/0.6.0 上的提交）：构建产物与按需加载 81993f98；绘制层运行时 c5af9dc8；grid、flex 改由它画 3a031263；审查返工 73b3120b、7e807dba、46f00179；文档 70ff28b7；相关卡片同步 f40b8fdd、ddd16694；交最终审查 20e164a9。内容去处：用户可见的改动在 CHANGELOG（Grid/Flex 由 Chrome 的叠加层代码绘制一条），限制在 `docs/limitations.md`「Layout overlays」，结构在 `domains/overlay/inspector-overlay/README.md` 与 `drawing.ts` 头注释。
- 2026-12-01 审查返工（review-frames-drawing 卡）：安装失败后不再重试（D1）、宿主被移走后事件驱动的层空白（D3）、标签平台取页面 UA（D5）、悬停切换重建 iframe（D7）、帧循环和监听器走页面全局（D8）、构建期全局名分析不分作用域（D9）已修；加载失败的重试经实测有效（D6，只加了锁定测试）。提交见该卡。
