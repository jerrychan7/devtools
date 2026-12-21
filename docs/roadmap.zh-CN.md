# 路线图

[English](roadmap.md) | 简体中文

已经讨论过、还没做的事，以及没做的原因。只记录方向和已知的取舍，不承诺时间。做完的条目移到 CHANGELOG。

## Android 上通过 ADB 无线调试拿到真正的 CDP

**动机**：页面内的 CDP 有些事情做不到，比如截图（现在是 snapDOM 按 DOM 重新绘制，标注 `approximate`）、真实的网络耗时、性能面板、断点。Android 上的 Chrome 本身有完整的 CDP，打开 Android 系统的「无线调试」（Wireless debugging，Android 11 起）后，电脑就能不插线连上手机里的 Chrome。

**设想**：remote-server 一侧借助 `adb`（配对、连接、`adb forward tcp:<端口> localabstract:chrome_devtools_remote`）连上手机里 Chrome 的真 CDP。页面里的探针仍然负责早期日志这类真 CDP 没有的东西，两边合起来给前端用，或者在能用真 CDP 时直接切换过去。

**还没定的问题**：

- 两个 CDP 来源怎么合并，按方法分流、整体切换，还是前端开两个连接；
- 配对流程（配对码、mDNS 发现）放在 CLI 还是界面里；
- 用户的电脑上没有 `adb` 时怎么办，比如附带一个，或者用纯 JS 实现 ADB 协议；
- 怎么测试：CI 上没有真机，模拟器能否代替。

**状态**：只是方向，没有讨论具体方案。

## 其他能在页面里补上的功能

都能用页面里的标准 API 实现，结果能和 Chrome 对齐。

| 项目 | 现状 | 页面内的做法 |
|---|---|---|
| 常驻叠加层的剩余差距 | Grid 和 Flex 由 Chrome 的叠加层代码绘制，但数据不全：grid 同一条线有多个名字时按我们的顺序列出，不是 Blink 的（它哈希表的顺序），一个标签里的多个线名可能排得不一样；容器查询叠加层标出的后代、scroll-snap 叠加层画的 snap area 每秒重找一次，是哪些有变化时最多晚一秒才画出来，大容器的后代分块重找（每帧最多 4 ms），还要再晚几帧（它们的框每帧都跟） | Grid、Flex：补算 Chrome 叠加层代码要的字段；容器查询、scroll-snap：在布局变化时重找，而不是每秒一次 |
| 高亮里的 `shape-outside` | 浮动元素 `shape-outside` 的形状和 `shape-margin` 不画进高亮（配置的 `shapeColor`、`shapeMarginColor`，DevTools 悬停节点时会设）；Chrome 把它们加进路径（AppendPathsForShapeOutside） | 按计算出的 `shape-outside`、`shape-margin` 和浮动元素的盒算出形状（基本形状和盒关键字；图片按页面读得到的 alpha 通道），加在盒的路径之前 |
| 区域截图 | `Overlay.setInspectMode` 的 `captureAreaScreenshot`（命令菜单的「Capture area screenshot」）返回成功但什么也不做：没有拖选，不发 `Overlay.screenshotRequested`；Chrome 的工具接管输入、画出拖出的区域并请求截图 | 模式开着时在页面上加一层接管输入，由 Chrome 的叠加层代码（`screenshot` 页）绘制，带区域发 `Overlay.screenshotRequested`，`Page.captureScreenshot` 再按它裁剪 |
| 外壳模式下的 PWA 安装 | 外壳模式把顶层文档换成外壳，页面的 `<link rel="manifest">`、`theme-color`、图标只在页面 iframe 里；Chrome 只按顶层文档判断能否安装，所以地址栏的安装图标和安装提示不出现，`beforeinstallprompt`、`appinstalled` 只发给顶层 window，页面自己的安装按钮收不到 | 外壳按白名单（`link[rel=manifest]`、`meta[name=theme-color]`、`link[rel~=icon]`、`apple-touch-icon`、`mask-icon`、`application-name`、`apple-mobile-web-app-*`、`mobile-web-app-capable`、`color-scheme`）把页面 iframe 里的这些标签复制到自己的 `<head>`，地址按页面文档转为绝对地址，用 MutationObserver 跟上改动，页面跳转后整体换掉；外壳拦下顶层的 `beforeinstallprompt`，在页面里派发同名事件，`prompt()` 转回顶层的真实事件，`appinstalled` 同样转发。需实测：在 iframe 里点击后顶层 `prompt()` 能否拿到用户激活 |
| `offset-path` 移动的盒子 | 祖先（或自身）沿 `offset-path` 移动、又在变换下的元素，`DOM.getBoxModel`、`DOM.getContentQuads` 退回外接矩形：这种移动没有像变换一样跟上 | 按计算样式把 offset 变换（路径上的位置、`offset-rotate`、`offset-anchor`）与其他变换组合 |
| `::backdrop` 伪元素 | 模态 dialog、打开的 popover、全屏元素下，DOM 里没有 `::backdrop` 节点，它上面的动画指向宿主元素；Chrome 会显示该伪元素（`DOM.pseudoElementAdded`，并列在宿主的 `pseudoElements` 里），动画也指向它 | 把 `backdrop` 加入伪元素节点，宿主位于顶层（`:modal`、`:popover-open`、`:fullscreen`）时存在。难点：伪元素类型表与 CSS 域共用（匹配样式、层叠、计算样式更新、浏览器默认样式），加入后 CSS 域的输出会变，需另行与 Chrome 对照；`showPopover()` 和全屏不改任何属性，要监听 `toggle` 与 `fullscreenchange` 事件 |
| Firefox、Safari 的浏览器默认样式 | 只附带 Chromium 的 `html.css`：页面在 Firefox 或 Safari 里时，Styles 显示的 user agent stylesheet 规则是 Chrome 的，与实际生效的不同 | 按内核加载对应的样式表，匹配逻辑不用改：Firefox 的在 `layout/style/res/`（`html.css`、`forms.css`、`ua.css` 等，MPL-2.0），Safari 用 WebKit 的 `html.css`（LGPL，与 Chromium 同源）。难点：大量 `-moz-` 私有语法会被页面的解析器丢掉，先实测能保留多少规则；没有 CDP 可以逐条对照，只能和各家 DevTools 人工比对或用 `getComputedStyle` 间接校验；只能钉住一个版本作为近似 |
| 隔离世界的剩余部分 | 在页面自己的世界里模拟（[能力边界](limitations.zh-CN.md#isolated-worlds)）：在世界里 `Runtime.evaluate` 的 `var` 和函数声明不会保留；合并的沙箱 iframe 的 frame 会被 `Page.createIsolatedWorld` 拒绝 | 声明：改写成世界全局对象上的属性，像控制台输入的声明那样处理（`domains/runtime/repl.ts`）。合并的 frame：按 `frameId` 把 `Page.createIsolatedWorld` 路由给 iframe 的代理（core/frames/merged-frames.ts）。做不到的：世界会读到页面的全局变量和对内置对象的改动，只有独立的 realm 才能避免 |

价值有限的：性能监视器（`Performance.getMetrics`，只有 DOM 节点数和 Chrome 的 `performance.memory`）；事件监听器的源码位置（只能在添加时记录调用栈，影响性能）。不做：问题面板里的低对比度，Chrome 自己已经去掉了 `Audits.checkContrast` 和低文本对比度问题。

优先级最低：带命名空间前缀的选择器（如 `svg|a`、`[xlink|href]`）的静态匹配。现在样式表声明了 `@namespace` 时，带前缀的选择器要把一张探针表临时采用进文档，用 `getComputedStyle` 读出是否匹配，每次都会引起样式重算，并有一笔和文档规模成正比的固定开销（约每 1 万个元素 2.3ms，采用和移除各一次）。做法：把选择器拆成复合选择器，去掉前缀后用 `matches()` 判断，再比对元素的 `namespaceURI`，组合器自己处理，`[ns|attr]` 用 `getAttributeNS`；前缀出现在 `:is()`、`:not()`、`:has()` 参数里或带伪元素时，仍然走探针。难点是默认命名空间的边界（`*`、类型选择器、`:is()` 内部），要逐项和 Chrome 对照。只有带前缀的选择器多、探针成为热点的页面才值得做。

## 没有效果的命令

已定：页面做不到的命令返回服务器错误（-32000），信息是「Not supported in the page: <原因>」（`cdp-agent/domains/stubs.ts`）：Autofill 的地址、后台服务记录、需要 worker 本身的 Service Worker 命令（调试、启动、停止 worker，投递推送消息和周期性同步事件；等待中的 worker 不响应页面请求时的 `skipWaiting`）、页面加载时强制更新（关闭时返回成功）、自动深色模式、开启焦点模拟（关闭时返回成功）、重置双指缩放、禁用 JavaScript（关闭时返回成功）、CPU 限速（倍率大于 1）、绕过 Service Worker、跟踪兴趣组和共享存储、远程目标地址、安全隔离状态（COOP、COEP、CSP 是响应头）、浏览器的功能开关、网络限速（设了延迟、吞吐量或丢包就算；都不设或只设离线时返回成功），以及启用只有浏览器才有事件的域：`Autofill`、`Database`（WebSQL）、`HeapProfiler`、`Preload`、`Profiler`。前端不记录服务器错误，这些命令失败时它的各个模型照常启动；Frames 视图不显示隔离状态一节，跳出跟踪视图显示为未启用，与之前编造的回答效果相同。读取类命令同样返回失败而不编造数据，`CSS.getEnvironmentVariables` 则读取页面解析出的 env() 值。只能做一部分的，按核心效果判断：核心效果做不到就算做不到（如焦点模拟保不住 `:focus` 样式），否则算还没做（如 UA 覆盖改不了文档自身的请求，但 JS 和之后的请求能读到）。能在页面里做但还没做的命令仍返回成功，列在上面的表里；页面以后能给出事件的域（`Accessibility`、`Animation`、`Audits`、`Log`、`ServiceWorker` 已实现）启用时也返回成功；`Inspector.enable` 管的是连接本身，也返回成功。

## 从旧版本线发布补丁

DEV.md「给旧版本打补丁」一节记下的两处缺口：CI 不在 `release/**` 分支上运行；发布时会无条件移动 npm 的 `latest`、`chrome-<里程碑>` 以及 GitHub 的 Latest release。方案是在 `scripts/release.ts` 里按 semver 判断该打哪些标签。等第一次真要给旧版本打补丁时再做。

## 搁置的问题

- **外壳模式下分隔条拖动**：Chrome 会把鼠标事件留在按下时所在的 frame，拖快了分隔条会跟丢。在 headless 下复现不了，之前的改动已全部撤回。
- **触屏体验**：要优化的地方很多，但都很零碎，优先级低。其中一处：触摸按住时关掉再打开触摸模拟，Chrome 里这次触摸仍在继续，下一次触摸开始被当作它的移动（159 实测）；我们开始一次新触摸。
- **`src` 跨源的沙箱 iframe**（同站或跨站）：拒绝连接，只显示为元素。Chrome 把同站的留在页面的 target 里，跨站的作为子 target。维持现状：沙箱文档的源是 `null`，信任它只能信任 `src`，而帧内导航会让 `src` 无从验证；这类场景少，收益抵不上多出来的信任范围。
- **嵌套并入的沙箱 iframe**：并入的沙箱 iframe 里再嵌一个带探针的沙箱 iframe，显示为空 iframe，Chrome 显示它的文档；可由外层代理转交，让它的代理再并入（core/frames/merged-frames.ts）。并入的沙箱 iframe 里不带探针的 iframe（带 zoom 也一样）对它是跨源的（沙箱标志会继承），够不到（Chrome 159 实测）。
- **并入的沙箱 iframe：起初 about:blank 的执行上下文、导航的 `loaderId`**：执行上下文没有（Chrome 只对 iframe 导航前就已连上的客户端报出，我们的客户端很少这么早连上）；`frameNavigated` 的 `loaderId` 不变：页面分不清 iframe 是在它开始观察前就已 load 完，还是还没 load，换新 id 又会和文档请求的 `loaderId` 对不上。
