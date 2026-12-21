# review-input

- 目标：修掉 2026-12-01 多角度审查在 input-pointer-leave 相关代码里发现的问题
- 验收：下列各条按实测处理完（修复配对照测试，或写进 limitations/roadmap，或判定不改并写明依据）；相关测试、lint、typecheck 通过
- 状态：待最终审查
- 负责会话：review-input
- 基准版本：159.0.8154.13
- 开始：2026-12-01　最后更新：2026-12-01

## 审查发现

行号以 dev/0.6.0 的 cd499fef 为准，主文件 `packages/devtools-anywhere/src/cdp-agent/domains/input/input.ts`。对照测试都在 `input-boundary.conformance.test.ts`（7f27d9fa），修复在 d88c36b7。

### 中
1. 新进入的文档或 shadow 根派发边界事件时还没被监听。
   - Chrome：首次进入 iframe / shadow 树时，pointerover 监听器移除被悬停元素，同一次移动里随后的 mouse 事件不再发给它，下一次移动 pointer 从接替者起（`over frame-box < frame-box`）、mouse 从被移除元素起（实测 159）
   - 处理：已修。派发前先观察新根；每种指针在每个文档的事件之前先取走已有记录，再记下新悬停（「a hovered element removed by the over of a first entry …」）
2. 移除记录按最终的树判断，同批「先移除祖先、再移出目标」得到已脱离的接替者。
   - Chrome：接替者是最外层被移除节点当时的父节点（`over inner < body`；shadow 树里先移除元素再移除宿主时接替者是宿主的父节点，实测 159）
   - 处理：已修。每个悬停记下当时的祖先链，按记录顺序在链上重放移除（「a hovered element and its ancestor removed in one task」）
3. 用了页面的 `MutationObserver`。
   - 处理：已修。改用 `core/natives.ts` 的 newObserver / observe / takeRecords / disconnect
4. enter / leave 与 click 的祖先链沿 light 树。
   - Chrome：沿扁平树（`159 boundary_event_dispatcher.cc` BuildAncestorChain 用 FlatTreeTraversal::Parent；click 的共同祖先 `mouse_event_manager.cc:363` 用 ParentForClickEvent = FlatTreeTraversal::Parent；按下聚焦 `:561` 用 FlatTreeTraversal::ParentElement）。实测 slot、wrap 收到 enter/leave
   - 处理：已修。boundary、触摸的 enter/leave、click、聚焦改走扁平树；移除仍按含 shadow 的树（Chrome 的 NodeWillBeRemoved 同样）（「enter, leave and click along the flat tree …」）

### 低
5. 多个 observer 的记录不按全局顺序处理。
   - 处理：已修，与第 2、3 条一起：一个 observer 观察所有根
6. 前一组边界事件的监听器移除节点后仍向脱离节点派发。
   - Chrome：out / over 只发给仍在文档里的目标，祖先链在 out 之后才取、目标已脱离则为空（`boundary_event_dispatcher.cc` SendBoundaryEventsSameOrigin；实测 159）
   - 处理：已修，照 Blink 的顺序实现（「a hovered element removed by the listener of an earlier boundary event」）
7. 指针事件字段。
   - Chrome（实测 159）：pointer 事件 detail 为 0；移动引起的 pointerover/out/enter/leave/move 的 button 为 -1，按下引起的为所按的键；鼠标的 pressure 为 0（CDP 不带 force）；click、auxclick、contextmenu 是 PointerEvent（contextmenu detail 0）；触摸的 pointer 事件按住时 pressure 1、抬起后 0，detail 0；点按的 click 是 touch 类型的 PointerEvent；兼容 mousemove detail 0
   - 处理：已修（「the button, pressure and detail …」「the fields of pointer events of a tap …」）。原审查说的「按住时 pressure 0.5」实测不成立
8. 触摸在视口外抬起时悬停数组层级错位。
   - Chrome：兼容事件落在视口内的点，经过外层文档（`mouseout box < frame`、`mouseover frame:html`）；是否算点按与落点由手势识别决定（实测 3 次里 1 次不算点按；3 抬到 -5 落在 2）
   - 处理：已修。取离抬起点最近的视口内的点命中，按完整路径悬停；因 Chrome 不稳定，用例只检查我们这边（「a tap in an iframe at the edge …」）。顺带实测并修了「点按进入的 iframe 文档在鼠标直接离开时不收 leave」（「the mouse leaving an iframe a tap went into」）
9. 会话结束后状态不释放。
   - 处理：已修。`session.onReset` 断开 observer，清空悬停、按下、触摸与触摸模拟
10. 按下所在 iframe 被移除再插入后仍捕获。
   - Chrome：仍捕获，进入 iframe 的新文档；放回后紧接的第一次事件有时先按命中处理（新文档未布局时）（实测 159）
   - 处理：判定不改，现有行为与 Chrome 布局后的行为一致；放回后第一次事件的时机差异归入 `work/final-review/input/input-hover-after-layout.md` 一类的时机问题，接受；加对照用例（「a drag goes on into an iframe removed and put back」，放回后先强制布局）
11. `removals` 每个被移除节点 × 目标都重算 `ancestry`。
   - 处理：已修。先用各悬停链节点的集合过滤，命中才在链上查找
12. `work/final-review/input/input-pointer-leave.md` 过时。
   - 处理：已更新「悬停的元素被移除」的「我们」与处理栏（补 4af5ff56、5851d352、d88c36b7）、enter/leave 沿扁平树；该卡提交号核对过均已在 dev/0.6.0 上，无需替换

关于「被移除节点的接替者只能根据 MutationObserver 记录事后判断」：按序重放后与 Chrome 实测一致，没有可观察差异，不写 limitations。

### 范围外发现
- 页面变化后 Chrome 不等移动就按上一点更新悬停 → 新卡 `work/final-review/input/input-hover-after-layout.md`
- 触摸指针记得上一次触摸、触摸开始时鼠标悬停是否清空的条件、视口外抬起的触摸 → 新卡 `work/input-touch-pointer-memory.md`

## 进度

- 下一步：用户最终审查；主会话合入 dev/0.6.0
- 卡住：无
- 已完成：12 条逐条实测并处理（7f27d9fa 对照测试、d88c36b7 修复）；三个角度复审（正确性与生命周期、Chrome 对照与测试、文档与提交）后返工 ef768716、1bca9390，复审通过。接受的余项：悬停文档被移走或触摸清空鼠标悬停后，旧文档的 observer 根要到下一次 hover 才释放（只多持有引用，无错误事件）
- 内容去处：CHANGELOG 一句（d88c36b7）；limitations、roadmap 无；各条决定与依据在本卡与 d88c36b7、ef768716 正文；范围外差异在 `work/final-review/input/input-hover-after-layout.md`、`work/input-touch-pointer-memory.md`
- 测试：input*.conformance（5 个文件）与 overlay-isolation 103 条全绿；lint、typecheck 通过；探针未改
