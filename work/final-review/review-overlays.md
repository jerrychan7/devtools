# review-overlays

- 目标：修掉 2026-12-01 多角度审查在容器查询、scroll-snap、device、overlay-errors、overlay-debug-borders 代码里发现的问题
- 验收：下列各条按实测处理完（修复配对照测试，或写进 limitations/roadmap，或判定不改并写明依据）；相关测试、lint、typecheck 通过
- 状态：待最终审查
- 负责会话：review-overlays（worktree review-overlays-927e74）
- 基准版本：Chrome 159.0.8154.13
- 开始：2026-12-01　最后更新：2026-12-01

## 审查发现

行号以 dev/0.6.0 的 cd499fef 为准，`overlay/` = `packages/devtools-anywhere/src/cdp-agent/domains/overlay/`。

### 中
O1. WCO 命令在 fanOut 里（`overlay/overlay.ts:326-334`、`:749-755`），并入的沙箱 iframe 会再画一条标题栏；子代理（`childTargets.parentMerged`）只结束检查模式与高亮、不画。补对照测试。　→ 已修（e2fb00df）：子代理只结束检查模式与高亮，不画；沙箱对照测试逐像素比 Chrome。；之后 overlay-inspect-tool 卡改为：子代理只藏高亮、不装工具，检查模式保留，页面下次 pick 时让它挑回来（f3430405）。
O2. 常驻叠加层缺配置时每帧抛错、整个重画循环停掉（`overlay/tools.ts:334-353` 的 `set` 不校验，`:252-259,276-318` 的 `draw` 无 try；`highlights/container-query.ts:89`、`highlights/scroll-snap.ts:349`）。`set` 里用 `params.ts` 的 mandatory/deserialize 校验数组与各条目 config，与 Chrome 的 -32602 对齐；`draw()` 单条目出错不影响其他条目与下一帧调度（review-geometry-grid-flex 卡 F14 也指向这里，以本卡为准）。　→ 已修（79314399）：set* 按绑定反序列化整张列表（含各 config 字段，并入帧的 id 放宽到安全整数）；draw 先调度下一帧，单条目出错只跳过该条目、不记 console。F14 同此。
O3. 大容器上被查询后代每秒整棵重算（`highlights/container-query.ts:52-70`、`core/style/container-query.ts:136-153`），body/html 设 container-type 时每秒一次长任务。改为失效驱动、切片或设上限。需实测规模。　→ 已修（06422ddd）：实测 1 万后代我们 128–199 ms、Chrome 14–36 ms；首次仍一次算完，之后分块重找（所有容器合计每帧 ≤4 ms），roadmap 已补（38f83e44）。不用失效驱动（CSSOM、尺寸变化无事件），不设上限（会少列）。
O4. `setShowScrollBottleneckRects` 归为做不到可能不对（`domains/stubs.ts:66`、`docs/limitations.md:367`）：探针已记 passive 标志（`probe/index.ts:519`），阻塞 touch/wheel 监听区域可近似。先实测 Chrome 画哪几类区域，再按「部分能做看核心效果」重判。　→ 重判为能做并已实现（a1c000e2、b72db637、058c1638）：核心是阻塞的 touch/wheel 监听与 touch-action 区域，探针能拿到；合成器判定的三类主线程滚动区域做不到，写进 limitations。探针 minify 后 40799 → 40960 字节（+161）。

### 低
O5. 常驻层、铰链、WCO 在 `Overlay.enable` 之前就画（`tools.ts:334-433`、`overlay.ts:749`）。实测 Chrome 后补检查或推迟。　→ 已修（0cf98c92）：实测 Chrome：铰链、刘海在 enable 前照画；常驻层列表收下但不画，直到启用后下一次选工具；WCO 在 enable 前报 -32600。
O6. scroll-snap 在 CSS zoom 下单位混用（`scroll-snap.ts:273-298,327-330,187-192`）：scroll-padding/scroll-margin 没乘 zoom，滚动条取整假设整像素。需实测，补 zoom 用例。　→ 已修（5fe0e9f3、fdc840c9、33186a00）：padding 按容器 zoom、margin 按子项 zoom；滚动条宽度在 zoom>1 时可能差 1 像素，写进 limitations（e473379c）。
O7. RTL 根元素的视口滚动条一律按右侧（`scroll-snap.ts:230,202`）。需实测 `<html dir=rtl>`。　→ 已修（4dcef084）：实测顶层主框架滚动条一律在右（`placeRTLScrollbarsOnLeftSideInMainFrame` 默认关，`layout_view.cc:290-308`），同源 iframe 按 body 的 rtl 放左。
O8. `scroll-padding` 用 min/max/clamp 时被逐项相加（`scroll-snap.ts:14-19`）。　→ 已修（757fe258）：真正求值 calc/min/max/clamp。
O9. 容器查询 `lineStyle` 省略规则与 Blink 不同（`container-query.ts:73-76`），复用 scroll-snap 的 `isTransparent`。　→ 已修（0c6478fb）：复用 `isTransparent`（`inspector_highlight.cc:448`）。
O10. 容器自身或祖先 `display:none` 时仍列出被查询后代（`core/style/container-query.ts:143-151`）；未分配 slot 的 light 子元素同理。　→ 已修（d5dc9ccf）：沿 flat tree 判断有无样式；页面脚本读过计算样式后 Chrome 会列出、closed shadow root 的 slot 读不到两点写进 limitations（d2e77d57）。
O11. WCO 打开时常驻层和铰链照画（`overlay.ts:403-422`、`tools.ts:312-316`）。需实测 Chrome 是否同屏只有一个模式。　→ 已修（0cf98c92）：实测 Chrome 同一时刻一个工具、一个叠加层页面：WCO 显示时不画常驻层、铰链、刘海；隐藏后标题栏在铰链/刘海撑着时留在原页面；另测得 highlightRect/Quad 也不画常驻层、常驻层页面不画铰链，一并按此实现。
O12. `checkWindowControls`（`overlay.ts:337-357`）与 `params.ts` 反序列化规则不一致（报错顺序、非对象时的错误文本）；改用 deserialize 并加 boolean。　→ 已修（a2d70b03）：改用 deserialize，补 boolean 类型；null 也报错。
O13. 刘海圆角上限 `Math.min(w,h)/2`（`highlights/device.ts:64`）可能应为整数除法。用奇数短边对照用例验证。　→ 判定不改：Chrome 用 `/ 2.f`（`inspector_overlay_agent.cc:358`），与我们一致；奇数短边用例逐像素一致，已加进 device 测试（0cf98c92）。
O14. 卡片：容器查询、scroll-snap、device、errors、debug-borders 卡里的提交号换成 dev/0.6.0 上的；`overlay-errors.md` 正文三条差异仍是「待定/待实测」、进度「已完成：无」，按实际补全；`overlay-debug-borders.md` 范围外条目（ui-entries 冒烟测试缺 `DevtoolsAnywhere`）「决定」为空，处理或另开卡；`overlay-scroll-snap.md` 范围外两句（flex 滚动条测试、去掉 `overflow:hidden`）已过时。　→ 已做：五张卡提交号换成 dev/0.6.0 的；overlay-errors 三条补全；debug-borders 范围外条目已修（99f8bf11）；scroll-snap 卡范围外句改为现状。

## 进度

- 下一步：等用户最终审查
- 卡住：无
- 已完成：O1–O14 全部处理（见上各条）；相关测试（overlay 目录、ui-entries、listeners）、lint、typecheck 通过
- 复审：三路（正确性与 Chrome 对照、生命周期与性能、文档与测试）；返工 847f26ae（隐藏时停帧循环、顶层 highlightFrame 未启用时成功）、b4952987（容器隐藏后再显示重找）、fd6fe78b（滚动性能遍历限频）及卡片补正
- 范围外（已落卡）：检查模式在别的工具接管后仍拦截输入、标题栏结束检查模式、视口尺寸标签与常驻层 → 新卡 `work/overlay-inspect-tool.md`；`flex.ts`、`grid-layout.ts` 在 zoom>1 时滚动条可能差 1 像素 → 已告知 review-geometry-grid-flex 会话；O4 实测时 Chrome 左上角出现一块原因不明的淡蓝框（关开关即消失），未查明，我们不画；`dom.ts` 调 `queryingDescendants` 未传 closed shadow root 信息，`DOM.getQueryingDescendantsForContainer` 对 closed shadow root 宿主的 light 子元素一律当已分配（已写进 limitations d2e77d57）
