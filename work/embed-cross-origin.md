# embed-cross-origin

- 目标：决定跨域 `<embed>` 文档作为子目标这一项的去向：做（全部，或只做能确定认出的部分），或从 roadmap 移进 limitations
- 来由：0.4.0 清单组 8（跨域 iframe 里 `DOM.scrollIntoViewIfNeeded` 继续滚动父页）的遗留「跨域 `<embed>` 没做」；`docs/roadmap.md:31`、`docs/roadmap.zh-CN.md:31`
- 验收：去向未定（差异 1 待拍板）。不论去向，先写 `packages/devtools-anywhere/src/cdp-agent/core/frames/embed-oopif.conformance.test.ts` 的 `chrome:` 测试，钉住进度里 Q1、Q4–Q8 的结果
  - 做：下列全绿即达成：`embed-oopif.conformance.test.ts` 的 `ours:` 端到端（子目标、DOM `frameId`、`DOM.getFrameOwner`）；`packages/devtools-anywhere/src/frame-links/frame-links.test.ts` 新增 embed 用例（单个跨域 embed 链接、被 ping 后重链、移动后换 frame id、同一文档两个跨域 embed 时都不链接）；`packages/devtools-anywhere/src/cdp-agent/domains/dom/dom-oopif-scroll.conformance.test.ts` 的 embed 版；`packages/devtools-anywhere/src/cdp-agent/domains/input/input-oopif.conformance.test.ts` 的 embed 与 `<object>` 按下聚焦（差异 4）
  - 写进 limitations：上面的 `chrome:` 测试全绿，limitations 与 roadmap 中英文已同步
  - 差异 3：`packages/devtools-anywhere/src/cdp-agent/core/frames/frames-shadow.conformance.test.ts` 加 shadow 树里的同域 `<embed>`
- 状态：进行中
- 负责会话：embed-cross-origin（worktree `embed-cross-origin-5523a5`）
- 基准版本：159.0.8154.13（本轮读代码时 `chrome` 为 159.0.8154.13，前端 REVISION 3d485675；Q1–Q8 在 159.0.8154.13 实测）
- 开始：2026-11-30　最后更新：2026-11-30

## 复现与截图

截图不入库，只记生成步骤；随时可在无头 Chrome for Testing（基准版本）下重新生成。

跨域要两个源：沿用 `packages/devtools-anywhere/test-support/oopif/oopif.ts` 的 `launchOopif()`（`--site-per-process`，`oopif.test` 映射到 127.0.0.1）。父页在 `localhost`，子页在 `127.0.0.1`，要第二个跨域源时用 `oopif.test`；链接时两边都装探针、互信（`data-frame-origins` / `data-parent-origins`）。

- 测试页（建议，未建）：
  - 差异 1、2、4：扩充 `packages/devtools-anywhere/test-support/frames/frame-link-parent.html`，加查询参数 `owner`（`iframe` 默认、`embed`、`object`），仍以 `id="child"` 建元素，`src`（object 为 `data`）取 `child`；子页沿用 `frames/frame-link-child.html`。`test-support/oopif/oopif-sides.ts` 的 `linkedUrl` 加 `owner` 选项，Chrome 与我们两侧同页对照（同现有 `dom-oopif-scroll`、`input-oopif` 的做法）
  - 差异 3 与 Q4–Q7：新建 `packages/devtools-anywhere/test-support/frames/child-windows.html`，按查询参数在文档树或 open shadow root 里放 iframe、object、embed 的组合（解析器插入、脚本同一任务插入、分任务插入），embed 分别指向 127.0.0.1 上的 HTML、图片、`display:none`；子页用一个收到询问就回报自己 URL 里编号的小页（建议新建 `frames/child-windows-child.html`），父页据此把 `window.length`、各 `window[i]` 与各元素的对应写进全局变量，供 `Runtime.evaluate` 读
- Chrome 截图：不适用：差异在链接与协议层，对照以 CDP 记录、DOM 与滚动位置为准（同 `dom-oopif-scroll.conformance.test.ts`）
- 我们的截图：不适用：同上；我们的截图由 snapDOM 按 DOM 重画，本来就画不出跨域文档

## 现状对照（读代码，未实测）

路径相对 `packages/devtools-anywhere/src/`，行号以 e5aad87f 为准。

- 同域 `<embed>`：`contentWindowOf` 在 `ownerDocument.defaultView[i]` 里找 `frameElement` 是它的子窗口（`cdp-agent/core/realm.ts:86-101`），找到就与 iframe 一样注册成 frame（`cdp-agent/core/frames/frames.ts:464-560`）
  - 已与 Chrome 对照：Page 树、`frameAttached`/`frameNavigated`、DOM `contentDocument`、执行上下文（`cdp-agent/domains/page/page-object-embed.conformance.test.ts:83-146`），frame 顺序（`cdp-agent/domains/page/page-frame-order.conformance.test.ts:61-69`），文档请求归它的 frame（`cdp-agent/domains/network/network-iframe.conformance.test.ts:192-232`）
  - 没有对照：`scrollIntoViewIfNeeded` 经 `frameElement` 往外滚（`cdp-agent/core/frames/geometry.ts:214-220,403-423`）；shadow 树里的见差异 3
- 同域 `<object>`：有 `contentWindow`/`contentDocument`，与 iframe 同路；显示图片的不建 frame（`page-object-embed.conformance.test.ts:74-81`）
- 跨域 `<object>`：`contentWindow` 跨域可取，`ownerOfWindow` 认得出（`cdp-agent/frame-owners.ts:31-34`），按代码会链接成子目标、DOM 带 `frameId`（`cdp-agent/core/nodes/nodes.ts:23-24,401-405`）。但链接相关测试（`frame-links/frame-links.test.ts`、`cdp-agent/core/frames/oopif.conformance.test.ts` 等）只用 iframe，跨域 `<object>` 没有测试，Chrome 侧也没实测；按下聚焦见差异 4
- 链接之后的环节不分 owner 种类：Target 域通告与 URL（`srcOf` 按 `sourceAttribute` 读 embed 的 `src`，`cdp-agent/domains/target/target.ts:81-89,155-173,391-400`），换文档时保留目标（听元素的 `load`，`cdp-agent/core/frames/child-targets.ts:228-243`），输入转发的坐标（`cdp-agent/domains/input/input.ts:143-157`），滚动映射（`geometry.ts:227-234,398-401`），`Overlay.highlightFrame` 找元素（`cdp-agent/domains/overlay/overlay.ts:296-308`）。跨域 embed 卡在最前面：认不出窗口
- 前端：带 `frameId`、无 `contentDocument` 的 `EMBED`、`IFRAME`、`OBJECT`、`FENCEDFRAME` 节点，都会去要子目标的文档来嫁接（`front_end/core/sdk/DOMModel.ts:320-328`；打包前端 REVISION 3d485675，本地检出 `devtools-frontend.ignore/devtools-frontend` 是同一提交）

## 实测结果（Q1–Q8）

2026-11-30 在基准版本无头 Chrome for Testing 159.0.8154.13（`--site-per-process`）实测。父页 `localhost:<端口>`，子页 `127.0.0.1:<端口>/child.html?n=<编号>`（子页启动时向 `parent` 发 hello，收到 ping 再发）；父页记下每条 hello 的 `event.source` 在 `window[i]` 里的下标。用父页的 page 会话加 `Target.setAutoAttach`（flatten、`waitForDebuggerOnStart`）。脚本与临时页在仓库外，已删；尚未写成 `chrome:` 对照测试。

- **Q1 子目标**：方法：`<embed src=跨域html width=300 height=200>`，记父会话事件与 DOM。结果：父会话依次收到 `Page.frameAttached`（`parentFrameId` 为父 frame）、`Target.attachedToTarget`（`type: "iframe"`，`parentFrameId` 为父 frame）、`Page.frameDetached`（`reason: "swap"`）；`DOM.getDocument` 里 EMBED 带 `frameId`（等于子目标的 targetId），无 `contentDocument`；`DOM.getFrameOwner(targetId)` 返回该 EMBED（`backendNodeId` 9）；父 `Page.getFrameTree` 不含它（`kids: []`）；`window.length` 为 1。另：之后改 embed 的 `src`，2 秒内父会话没有任何上述事件（未深究）。影响：roadmap 说法成立，Chrome 把跨域 embed 当子目标，差异 1 成立
- **Q2 滚动**：方法：父页 embed 在 `top:1000px`（视口高 600），在子会话对子页 `y≈2000` 的 `#t` 调 `DOM.scrollIntoViewIfNeeded`；同页换成 iframe 对照。结果：embed 与 iframe 完全一样：父 `scrollY` 0→888、子 `scrollY` 0→1822，`#t` 在子视口 `y=178`，embed 在父视口 `top=112`。影响：差异 2 成立，随差异 1
- **Q3 按下与键入**：方法：跨域 embed、object、iframe 内各有 `<input id=i>` 在 (10,10)，父会话对其 `Input.dispatchMouseEvent` 按下、松开，再 `dispatchKeyEvent` keyDown 带 text。结果：三者都一样：父 `activeElement` 为被点的 owner，子页 `activeElement` 为 `i`、`hasFocus()` 为 true，键入字符进入该 input（embed `"E"`、object `"O"`、iframe `"F"`），其他子页 `hasFocus()` 为 false。影响：差异 4 成立（Chrome 对 object、embed 照常聚焦并收键入）；`<frame>` 未测（需 frameset 页）
- **Q4 `window[i]` 顺序**：方法：五个跨域 owner，文档顺序 e0(embed)、i1(iframe)、o1(object)、e1(embed)、i2(iframe)，分别解析器插入、同一任务脚本插入、分任务（间隔 300ms）插入；`Page.getFrameTree` 不含跨域子 frame，故与 `Target.attachedToTarget` 顺序比。结果：`window.length` 都是 5；每条 hello 的 `event.source` 都 `===` 某个 `window[i]`。下标顺序：解析器 i1,i2,e1,o1,e0；同一任务 i1,e0,o1,i2,e1；分任务 e0,i1,o1,e1,i2（= 文档顺序）。三种情形下标顺序都与子目标通告顺序一致，与文档顺序在前两种下不一致（解析器插入时文档最前的 e0 排到最后）。影响：B 的前提「`window[i] === event.source`」成立；A 的顺序对应不可靠，再次确认不采用
- **Q5 shadow 树**：方法：文档树 iframe i1、i2 之间放 open shadow root，内有跨域 iframe si、同域 embed se、跨域 embed sx。结果：`window.length` 为 2（i1 下标 0、i2 下标 1）；si、se、sx 的 hello 来源都不在 `window[i]` 里，si 的 `contentWindow` 不等于任何 `window[i]`。Chrome 仍给三者都建 frame：si、sx 各通告 `type: "iframe"` 子目标，DOM（`pierce`）里都带 `frameId`；同域 embed se 在父 `Page.getFrameTree` 里、DOM 带 `contentDocument`（`documentURL` 为其 URL）。影响：B 的前提「`window[i]` 只含文档树的子 frame」成立；差异 3 确认 Chrome 给 shadow 树里的同域 embed 建 frame，而页面拿不到它的窗口
- **Q6 没有窗口的 embed**：方法：每页只放一个元素，看 `window.length` 与子目标。结果：跨域 html 基线 1（有子目标）；跨域图片 0；跨域 PDF（`type=application/pdf`）1，并通告 `type: "iframe"` 子目标（URL 为 PDF），无 hello；`display:none` 0；无 `src`/`type` 0；`<object data=跨域html>` 内的回退 embed 0（`window.length` 1 来自 object）。影响：图片、`display:none`、无 `src`/`type`、未显示的回退 embed 可从候选里剔除；PDF embed 有窗口但永远不 hello，B 下它算候选，会让同文档另有跨域 embed 时拒绝（不会认错）
- **Q7 frame 名**：方法：`<embed name=foo id=bar src=跨域html>`。结果：子页 `window.name` 为 `"foo"`；父页 `window.foo === window[0]` 为 true；`window.bar` 返回 embed 元素本身（不是窗口）。影响：D 在有 `name` 的 embed 上可用，id 不行
- **Q8 文档请求**：方法：同页跨域 embed 与跨域 iframe，父会话与子会话都 `Network.enable`。结果：两者的文档请求都只出现在父会话，`type: "Document"`、`initiator.type: "parser"`、`frameId` 为各自子 frame。影响：embed 的文档请求按 iframe 处理即可；我们的 `resourceType` 是否需要 `embed` 分支待对照我们侧

## 差异

差异 1、2 开卡时已知（来自 roadmap）；3、4 是本轮读代码新发现的。都还没有实测，问题编号 Qn 见「进度」。

### 1. 跨域 `<embed>` 的文档不作为子目标
- Chrome（实测 Q1）：建子目标，`type: "iframe"`、`parentFrameId` 为父 frame；父会话 `frameAttached` 后 `frameDetached`（`swap`）；EMBED 节点带 `frameId`、无 `contentDocument`；`DOM.getFrameOwner` 返回该 EMBED
- 我们（路径相对 `packages/devtools-anywhere/src/`）：
  - 认不出窗口：`<embed>` 没有 `contentWindow`；`contentWindowOf` 读父文档各子窗口 `window[i]` 的 `frameElement`，跨域的抛错被吞，返回 null（`cdp-agent/core/realm.ts:90-101`）
  - 握手：父页按 `event.source` 找 owner（`frame-links/parent.ts:81-82`、`cdp-agent/frame-owners.ts:16-34`），找不到就静默不答；子页只在启动、被 ping、从 bfcache 回来时 hello（`frame-links/child.ts:109-118,131-139`），于是一直不链接
  - ping：跳过没有窗口的 owner（`frame-links/parent.ts:152-158`）
  - DOM：`isCrossOrigin` 要先找到窗口（`cdp-agent/core/nodes/nodes.ts:23-24`），所以 embed 节点不带 `frameId`（`nodes.ts:401-405`），与显示图片的 embed 分不出；`DOM.getFrameOwner` 也找不到它（`cdp-agent/domains/dom/dom.ts:416-429`）。未链接的跨域 iframe 则仍带 `frameId`
  - 子目标：没有链接，Target 域不通告（`cdp-agent/domains/target/target.ts:391-400`）
  - 输入：父会话落在它上面的鼠标事件，在父页对 `<embed>` 元素合成派发（`cdp-agent/domains/input/input.ts:261-274` 之后的分支），与未链接的跨域 iframe 相同
  - 叠加层：`Overlay.highlightFrame` 找元素不分种类（`cdp-agent/domains/overlay/overlay.ts:296-308`），但前端拿不到它的 frame id；子页没有会话，里面的高亮、检查无从谈起
  - 截图：截图与 screencast 代码不区分 frame owner（`cdp-agent/domains/page/screenshot.ts`、`render.ts`），与跨域 iframe 相同，不属本卡
- 用户可感知：<待实测>。按代码，我们这边：Elements 里这个 embed 展不开；Console 的上下文里没有它，它的日志、请求、源码不进父页的 DevTools；子页若配了自己的前端，F12 按钮一直在（链接时才藏，`frame-links/frame-links.test.ts:330`）
- 能否做、成本：部分能（「方案评估」B）：每个文档至多一个跨域 embed 时可以确定认出；多个时，页面 JS 没有不扰动页面的确定办法（A、C–E）。改动都在 bundle，不涉及探针体积；量中等：`parent.ts` 的 hello 与 ping、`contentWindowOf` 取认出的窗口、`input.ts` 按下聚焦，加两源测试页与对照测试
- 做错的代价：认错高：A 文档嫁接到 B 元素下，输入按 B 的位置送进 A，滚动和高亮落在错的元素上，而且静默；代码可回退。只写 limitations 的代价低，日后可改
- 推荐：做 B（含 ping 未认领窗口），多候选与 shadow 树里的不链接并写进 limitations；不做 A。实测后 B 的前提成立：Q4 `window[i] === event.source`，Q5 `window[i]` 不含 shadow 树里的 frame；A 被 Q4 否定（解析器插入时 `window[i]` 顺序与文档顺序不同）。Q6：图片、`display:none`、无 `src`/`type`、未显示的回退 embed 没有窗口，可剔出候选；PDF embed 有窗口但不 hello，留作候选（只会拒绝）。Q7：有 `name` 的 embed 可用 D 作加试
- 处理：按推荐做 B
- 决定：做 B（主会话 2026-11-30 定）：唯一候选时认出并链接；多候选、shadow 树里的不链接，写进 limitations；不做 A

### 2. 跨域 `<embed>` 里的 `scrollIntoViewIfNeeded` 不滚动父页
- Chrome（实测 Q2）：与 iframe 相同，子页滚动且继续滚动父页（父 `scrollY` 0→888，子 0→1822）
- 我们：不滚动父页。子页的 `DOM.scrollIntoViewIfNeeded` 只在已链接父页时发 `DevtoolsAnywhere.scrollParent`（`cdp-agent/domains/dom/dom.ts:960-965`），embed 里的文档从不链接，所以不发；父页也只在已链接的端上收（`frame-links/parent.ts:140-146`）。父页这一段不分 owner 种类：`scrollFrameAreaIntoView` 按元素的盒子映射（`cdp-agent/core/frames/geometry.ts:227-234,398-401`），链接上就适用于 embed（读代码得出，未实测）
- 用户可感知：<待实测>
- 能否做、成本：随差异 1：链接上就可用，只需补 embed 版对照测试
- 做错的代价：低
- 推荐：随差异 1
- 处理：随差异 1
- 决定：

### 3. shadow 树里的同域 `<embed>` 不算 frame（新发现）
- Chrome（实测 Q5）：给 shadow 树里的同域 `<embed>` 建 frame（在 `Page.getFrameTree` 里，DOM 带 `contentDocument`）；`window[i]` 不含 shadow 树里的任何 frame（iframe、embed 都不含）
- 我们：`walkFrameOwners` 进 shadow 树访问得到它（`cdp-agent/core/frames/frames.ts:106-127`），但 `contentWindowOf` 只在 `ownerDocument.defaultView[i]` 里找（`cdp-agent/core/realm.ts:90-101`）。若 `window[i]` 不含 shadow 树里的 frame（HTML 规范如此，凭记忆，待对照原文），就找不到窗口，`#syncChildren` 跳过它（`frames.ts:500`）：没有 Page 树项、`contentDocument`、执行上下文。iframe 有 `contentWindow`，不受影响（`cdp-agent/core/frames/frames-shadow.conformance.test.ts` 已对照）
- 用户可感知：<待实测>
- 能否做、成本：若 Chrome 给它建 frame，页面拿不到它的窗口：embed 没有 `contentWindow`，它不在 `window[i]` 里，`getSVGDocument()` 只给 SVG 文档。实测已确认（Q5）：做不到，待写进 limitations（本轮只改卡片，未写）
- 做错的代价：低（文档）
- 推荐：写进 limitations
- 处理：已按推荐写进 limitations（同源 iframe 一节）
- 决定：写进 limitations（已做）

### 4. 链接的跨域 `<object>`、`<frame>` 按下时不先给 frame 焦点（新发现）
- Chrome（实测 Q3）：父会话的按下落在跨域 embed、object 上，与 iframe 一样送进其文档，里面的 input 获焦（子页 `hasFocus()` 为 true），随后键入进得去；`<frame>` 未测
- 我们：把按下转发进跨域 frame 前，只对 `<iframe>` 先 `contentWindow.focus()`（`cdp-agent/domains/input/input.ts:270-273`），注释说自 Chrome 158 起，跨域 frame 的页面要在其 frame 有焦点时才能把焦点给元素；`<object>`、`<frame>`（以及日后链接的 `<embed>`）走不到这一步
- 用户可感知：<待实测>（按代码推断：点进链接的跨域 `<object>` 里的输入框后，键入可能进不去）
- 能否做、成本：能：object、frame 用 `contentWindowOf(target)?.focus()`，embed 用认出的窗口；改一处加对照测试，成本低，不涉及探针
- 做错的代价：低，可改回
- 推荐：实测确认后做；与 embed 无关的 object、frame 部分可单独提交（或拆卡）
- 处理：实测确认后按推荐（可逆、低成本）
- 决定：

## 方案评估（读代码与平台规则，未实测）

前提：父页拿得到 hello 的 `event.source`，即 embed 里文档的窗口，缺的是「窗口→元素」。跨域窗口能读的只有 `parent`、`closed`、`length`、`[i]`、`postMessage`、`focus` 这类，`frameElement` 读不了，embed 也没有 `contentWindow`。所以各办法都是在「找不到窗口的 embed」（下称候选）里挑一个。

**A. roadmap 的排除法（按顺序对应）**。落地：在 `contentWindowOf`（`realm.ts:90-101`）旁加解析：父文档的 `window[i]` 去掉各 owner 的 `contentWindow`、同域 embed 的窗口和我们自己 UI 的 frame（`walkFrameOwners` 跳过它们，`frames.ts:111-115`；DevTools 前端的 iframe 在元素的 shadow root 里，`element/index.ts:168-185`），剩下的按下标与候选按某种顺序一一对应；`frame-links/parent.ts` 的 hello（:81-82）与 ping（:152-158）、DOM 的 `isCrossOrigin`（`nodes.ts:23-24`）改用解析结果。不可靠在：
1. 顺序：`window[i]` 不是文档顺序（roadmap）。HTML 规范按容器插入的先后排（凭记忆，待对照原文）；Chrome 可能按自己 frame 树的顺序，即建 frame 的先后（待对照源码，Q4）。两者正好在 embed 上分岔：Chrome 给 object、embed 晚建 frame，同一任务依次插入 object、iframe、embed、iframe，frame 顺序是 iframe、object、iframe、embed（`page-frame-order.conformance.test.ts:61-69`，`frames.ts:405-412` 的注释）
2. 插入史不全：注册表只在有人监听时记插入（`frames.ts:177,363-372,413-435`），建了 CDP 会话后才常开（`cdp-agent/index.ts:123-143,168`）；之前插入的按树序兜底（`frames.ts:519-522`），而树序不等于建 frame 的先后。要从头记就得进探针（在意体积）。晚建 frame 的规则也只对同一任务的插入对照过，解析器插入、布局时机、改 `src`/`type` 都没有
3. 一一对应不成立：显示图片或插件、`display:none`、还没建 frame 的 embed 没有窗口（Q6），跨域时父页分不出；剩余窗口少于候选时，按序对应会整体错位
4. shadow 树：若 `window[i]` 不含 shadow 树里的 frame（Q5），这些 embed 不在可数的窗口里

认错是静默的，代价高（差异 1）。结论：不采用。

**B. 唯一候选（以 hello 为准，不靠顺序）**。hello 的窗口 W 满足：`W.parent` 是该文档的窗口；W 在 `window[i]` 里；不属任何已知 owner（认领集合同 A）。那么 W 的容器只能是该文档文档树里的某个候选；候选恰好一个、未认领窗口也只有 W 一个时，就是它。图片、插件、`display:none` 的 embed 只会让候选变多而拒绝，不会认错；未认领窗口多于候选说明前提不成立，整体不认。
- 前提：Q4、Q5 成立（`window[i]` 与 `event.source` 是同一对象；`window[i]` 只含文档树里的子 frame）；认领集合完整（文档树都遍历得到）
- 覆盖：每个文档至多一个跨域 embed。Q6 若确认 `display:none`、无 `src`/`type` 的 embed 没有窗口，可从候选里剔除，覆盖更大。shadow 树里的不做：W 不在 `window[i]` 时只能按 shadow 树里的候选算，而封闭的 shadow root 未必都拿得到（`docs/limitations.md:156`），真主可能不在候选里
- ping：可直接发给未认领的 `window[i]`，不必认出元素（ping 不带页面信息，`frame-links/protocol.ts:13-17`）
- 顺带：未认领窗口数等于候选数时，每个候选都有 frame，可以不认对应关系就给 DOM 报 `frameId`（与未链接的跨域 iframe 一致，`nodes.ts:393-405`）；链接仍要认出对应
- 落地点：认出的结果存成 embed→窗口的弱映射，`contentWindowOf` 取用时校验（W 未 `closed`、`W.parent` 仍是该文档的窗口、元素仍连着），于是 `isCrossOrigin`、`DOM.getFrameOwner`（`dom.ts:416-429`）、`watchOwner` 判断移动（`frame-owners.ts:41,49`）、frames 的 `forget`（`frames.ts:340,571`）都能用上；按下聚焦用 W（差异 4）

**C. 子页自报，作多候选时的加试**。父页向 W 的确切源（hello 的 origin）发一条询问，子页核对来源后回报视口尺寸、`location.href`、`window.name`；父页与候选的内容盒尺寸、解析后的 `src`、`name`/`id` 比，只剩一个才认。能缩小歧义，消不掉（同尺寸、同地址常见）；两次测量之间尺寸变了、重定向或子页自己导航，会排除真主而认上一个巧合相同的，概率小但静默。hello、ping 不带页面信息（`protocol.ts:13-17`，为了能发往 `*`），自报只能放在父页证明了源之后，多一轮往返；旧版子页不答就按无信息拒绝。位置匹配不可行：子页拿不到自己在父页里的位置（按规范，跨域时 IntersectionObserver 的 `rootBounds` 为 null，`screenX/Y` 是顶层窗口的），只有可见裁剪量这类弱信号。

**D. 命名访问**。若 Chrome 用元素的 `name`（或 id）给 embed 的 frame 命名，且父页 `window[名字]` 对跨域子 frame 返回它的窗口（Q7，待对照源码），可用 `window[embed.name] === W` 核对。只覆盖有名字、子页没改过 `window.name` 的 embed，同名时取第一个；只能作加试。

**E. 主动扰动**。临时改某个候选（如尺寸），等子页报告看到了变化：能确定区分，但改了页面布局，页面的 ResizeObserver 与子页的 resize 都会触发，页面看得见。违背不扰动页面，不采用。

**F. 不认元素也链接（孤儿目标）**。W 已知，父 frame 由 `W.parent` 得出，可以先链接：Console、Sources、Network 可用；DOM 嫁接（前端靠 `DOM.getFrameOwner`）、输入转发、滚动转发、高亮都要元素，不可用。不会认错；但 `ChildLink.owner` 是必填的（`child-targets.ts:33-36`），Target、Input、Overlay、`parent.ts` 与换文档的计时（`child-targets.ts:228-243`）都要改，成本中高，比 Chrome 少了 Elements 里的文档。可作多候选时的退路，待拍板。

## 进度

- 下一步：
  1. 把 Q1–Q8 的实测（见「实测结果」，已完成）写成 `chrome:` 对照测试；补测 `<frame>` 的按下聚焦（Q3 未覆盖）。原计划：实测（基准版本的无头 Chrome for Testing，`launchOopif()`），每题写成 `chrome:` 对照测试（「验收」所列文件）：
     - Q1 跨站 `<embed src=…html>` 是否为子目标：父会话 `Target.attachedToTarget` 的 `type`、`parentFrameId`；DOM 里 EMBED 是否带 `frameId`、无 `contentDocument`；`DOM.getFrameOwner` 是否返回 EMBED；父会话的 `Page.frameAttached`、`frameDetached`（`swap`）是否同 iframe
     - Q2 embed 里的 `DOM.scrollIntoViewIfNeeded` 是否继续滚动父页（同 `dom-oopif-scroll.conformance.test.ts` 的做法）
     - Q3 父会话的鼠标事件落在跨域 embed、跨域 `<object>` 上，是否送进其文档；按下后里面的 `<input>` 是否获焦，随后的键入是否进得去
     - Q4 父页 `window.length`、`window[i]`：是否含跨域 embed 的窗口；与 iframe、object 混排时（解析器插入、同一任务插入、分任务插入、embed 在 iframe 前）下标顺序是否等于 `Page.getFrameTree` 的顺序；`window[i] === event.source` 是否成立
     - Q5 shadow 树：`window[i]` 是否不含 shadow 树里的 frame；Chrome 是否给 shadow 树里的同域 `<embed>` 建 frame（差异 3）
     - Q6 没有窗口的 embed：显示图片、跨域 PDF、`display:none`、无 `src`/`type`、在未显示回退内容的 `<object>` 里，各占不占 `window[i]`
     - Q7 embed 的 frame 名（子页 `window.name`）是否取元素的 `name` 或 id；父页 `window[名字]` 对跨域子 frame 是否返回它的窗口
     - Q8 跨域 embed 的文档请求在父会话 Network 里的归属与类型（我们的 `resourceType` 对 initiatorType `embed` 没有分支，`cdp-agent/probe/network.ts:106-135`）
  2. 对照源码：本机没有 Chromium 检出（未联网下载），以下待对照基准版本标签的源码（路径凭记忆，待核对）：`third_party/blink/renderer/core/page/frame_tree.cc`（子 frame 顺序，`window[i]` 是否跳过 shadow 树）、`core/html/html_plugin_element.cc` 与 `html_embed_element.cc`（何时建 frame、frame 名、图片与插件的判定）、`core/frame/local_frame_view.cc`（插件更新的先后）、Window 命名访问的绑定代码（跨域子 frame）、`content/browser/devtools/render_frame_devtools_agent_host.cc`（子 frame 目标的类型）
  3. 按结果补全各差异的 Chrome 与用户可感知，差异 1 交拍板；确定 JS 做不到的（差异 3，或差异 1 的多候选部分）当场写进 limitations 中英文
- 卡住：无
- 已完成：2026-11-30 读代码：现状、方案评估、待实测清单写入本卡（未提交）；2026-11-30 实测 Q1–Q8，结果写入「实测结果」与各差异的 Chrome 栏（未写对照测试，未提交）
