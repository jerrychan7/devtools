# review-frames-drawing

- 目标：修掉 2026-12-01 多角度审查在叠加层绘制层（overlay-drawing、overlay-top-layer、overlay-others）与 frames/embed（overlay-merged-frames、embed-cross-origin）代码里发现的问题
- 验收：下列各条按实测处理完（修复配对照测试，或写进 limitations/roadmap，或判定不改并写明依据）；相关测试、lint、typecheck 通过
- 状态：待最终审查
- 负责会话：review-frames-drawing（worktree review-frames-drawing-b0d503）
- 基准版本：Chrome 159.0.8154.13
- 开始：2026-12-01　最后更新：2026-12-01

## 审查发现：frames 与 embed

行号以 dev/0.6.0 的 cd499fef 为准，`src/` = `packages/devtools-anywhere/src/`。

### 中
E1. 跨域 embed 在节点发出后才有 frame 或才链接，DOM 不重发节点（`src/cdp-agent/core/nodes/nodes.ts:27-30,407-414`；`domains/dom/dom.ts:271-310` 只由同源 frames 变化触发），Elements 里展不开。订阅 `childTargets.onChild/onGone` 走 `resendFrameOwner`；补「先发节点后链接」对照测试。Chrome 重发需实测。
E2. 歧义消除后不再 ping（`src/frame-links/parent.ts:153-162,172-182`），CHANGELOG 第 9 行、limitations 第 262 行说法会误导。对未认领窗口节流补发 ping，或改文档。
E3. 连续两次合并 iframe 节点的 `highlightNode`，后一次被丢（`overlay.ts:577,588`，generation 画时才递增）。命令到达时占号。
E4. 叠加层发给并入 iframe 的请求没超时（`tools.ts:235,366-371`；`overlay.ts:579-584`），一个 iframe 不答就卡住整页 set*。用 `FAN_OUT_TIMEOUT`，超时复位 `pending`。

### 低
E5. 每次 set* 后，并入 iframe 已显示的常驻层闪一下（`tools.ts:261-263,359,369`）；用校验答复预填或按 nodeId+config 沿用旧数据。
E6. `merged.ts:149-150` 只缩放 baseline，没缩放 mainGap/crossGap（及 baseSize）；实测 Chrome 后统一，补 zoom 用例。
E7. 已有 frame 的未认领 embed 改成不可加载后，窗口可能认到别的 embed（`core/realm.ts:141-142,160-168,181-192`）；`image/svg+xml` 也被排除，可能不对。需实测。
E8. 不透明源 hello 在信任检查前就做了 embed 认定（`frame-links/parent.ts:53-69`）。

### 转来
G2.（review-geometry-grid-flex 卡转来，2026-12-01）并入沙箱 frame 内再嵌带 zoom 的同源 iframe：`domains/dom/merged.ts` 的 `quadsIn` 平移多除一层；并入节点高亮（`overlay.ts` 的 highlightMerged/remote）用报告值，缩小 k2 倍。需实测。

## 审查发现：绘制层

### 中
D2. 触摸或笔按在隔离手柄上后拖动状态卡住，下次点按把元素改到点按处并被吞（`domains/overlay/isolation-input.ts:233,249-273`，不看 `pointerType`，`pointerup` 不结束 `captured`）。需实测触摸兼容事件顺序。

### 低
D1. 包安装失败一次后该层整个会话不再画（`drawing.ts:176,229-236`，catch 没清 `this.loading`）；`keepOnTop` 用 `documentElement?.append`。
D3. 页面移走宿主后，悬停的 grid/flex、frame 高亮、WCO 标题栏变空白直到滚动/resize（`core/top-layer.ts:162-166`、`drawing.ts:203-221`、`overlay.ts:118-124,476`）。
D4. 对顶层 frame 调 `highlightFrame` 且未 enable：我们 -32600，Chrome 返回成功（`overlay.ts:660-668`，`showTool()` 在 `if (!owner) return` 之前）；CHANGELOG.zh-CN 第 19 行措辞同步。依据 Chromium `inspector_overlay_agent.cc:1206-1209,1820-1846`。
D5. 标签平台风格取页面的 `navigator.platform`（`drawing.ts:37-43,218`），会被我们的 UA 覆盖带偏；改读叠加层 iframe 自己的 navigator。需实测。
D6. 加载失败后「每隔几秒重试」可能无效（同 URL 的 `import()` 失败被 module map 缓存，`drawing.ts:175-188`；limitations 第 471 行）。实测；必要时加查询参数或改文档。
D7. 检查模式下悬停在 grid/flex 与普通元素间切换，每次销毁重建 iframe（`overlay.ts:424-426`、`drawing.ts:164-170`）；保留 iframe 只 reset。
D8. 每帧循环与 window 监听器走页面可见的全局（`tools.ts:321`、`isolation-input.ts:216`、`overlay.ts:418`），会被 zone.js 看到、被 `getEventListeners(window)` 列出；改用 natives 的 raf、listen/unlisten，或写进 limitations。
D9. 构建期自由标识符分析不分作用域（`scripts/inspector-overlay.ts:71-106`）；遇到既引用又声明的浏览器全局名时让构建失败。
D10. `domains/overlay/inspector-overlay/README.md:20` 与 `work/final-review/overlay/overlay-drawing.md`「结构」写的 `geometry/` 实为 `highlights/`。
D11. `work/final-review/overlay/overlay-top-layer.md:34` 层级顺序过时，按现 RANK（vision、tools、highlight、highlightDrawing、drawing、device、viewportSize、layoutShifts、fpsMeter）改。
D12. `work/final-review/overlay/overlay-drawing.md`「进度」停在实现前；补实现提交与内容去处。

另：各相关卡片（drawing、top-layer、others、merged-frames、embed-cross-origin）里的提交号换成 dev/0.6.0 上的哈希。

## 处理结果

提交号为本卡分支 claude/review-frames-drawing-b0d503 上的，合入 dev/0.6.0 后以合入后的为准（按标题对应）。

- E1 修：链接后重发 embed 节点（Chrome 实测先 childNodeRemoved 再带 frameId 的 childNodeInserted）。5857f41d
- E2 修代码：未认出窗口防抖补发 ping（只观察顶层文档、退避、6 次不中停）；残余边界进 limitations。f7386985、e99f5112、b0e7a94c
- E3 修：命令到达时占号；失败还回且代号不复用，连续失败时按失败留下的代号隐藏。1436de92、e01d0de5、412920b8、9122654d
- E4 修：并入 iframe 请求用 FAN_OUT_TIMEOUT；校验超时 set* 报错（Chrome 无此情形，写进 limitations）。6d9d7ee7、4deb16e0
- E5 修：校验答复预填；预填后在途旧答复丢弃。4ad780ce、e00597a7
- E6 修：实测 Chrome 的 baseSize、baseline 随 zoom 缩放，mainGap/crossGap 不缩放；原只缺 baseSize。4641d0ff
- E7 修：`image/svg+xml` embed 建 frame 计入候选；已有 frame 的 embed 改成不可加载后仍计入（Chrome 保留 frame，有 chrome: 钉测）；移除后插回同一父节点仍计入写进 limitations。6fe138e2、51258a1f、aba63b3b、016b66ae
- E8 修：不透明源 hello 先做信任检查；取舍（不受信的不改认定，同文档其他 embed 因此不链接）写进 limitations。904f6fb7、b0e7a94c
- D1 修：渲染失败清 loading；keepOnTop 无根元素不抛。03122972
- D2 修：实测触摸拖动不产生 mouse 事件、笔会；Chrome 把触摸 pointer 事件转给只听 mouse 的叠加层包，触摸不缩放。只有 mouse/pen 开始拖动。10189807
- D3 修：TopLayer.onBack，放回后当场重画。7017f0ec
- D4 修：顶层 frame 不查 enable（inspector_overlay_agent.cc:1206-1209）。代码与 review-overlays 卡 O5 的 5320556d 重合，rebase 时取其实现（`pickTool()`）；本卡留下对照测试与 CHANGELOG「顶层 frame 除外」措辞。bdb25451
- D5 修：读绘制 iframe 自己的 navigator（Chrome 按编译平台，:1607-1615）。8b9c9e70
- D6 不改：实测 Chrome 159 不缓存失败的动态 import，重试有效；加锁定测试。1013144b
- D7 修：悬停保留 iframe 画空；并入悬停同。6c081996、281d5feb、225f0a60
- D8 修：帧循环与监听器改走 natives（nextFrame、listenNative），HUD 一并。5654fafb、f7c8477d
- D9 修：按作用域解析自由标识符，当前名单不变。参数默认值与函数体同作用域、import/export 不处理：打包后的 main.js 无此写法，判定不改。c95dd59a
- D10 修：6d983319、2a69fa96。D11、D12 修：2a69fa96。
- G2 不改：实测并入沙箱 frame 内的 iframe 继承沙箱、对子页跨源，场景不可达；缺的嵌套并入进 roadmap。e35e4dd6
- 卡片哈希：五张 final-review 卡已换成 dev/0.6.0 上的哈希（2a69fa96、3e6de101）。
- 范围外：同源 frame 里的跨域 iframe/embed 推断链接不上、不透明源 embed 不并入 → embed-cross-origin 卡；页面自己 flex 的 zoom baseSize → review-geometry-grid-flex（已在 5c43647b 修）；test-support/assets 超 20 文件 → ff406b68。

## 进度

- 下一步：用户最终审查
- 卡住：无
- 已完成：E1–E8、D1–D12、G2 全部处理（见「处理结果」）；多角度复审至无问题；五张相关卡已同步
