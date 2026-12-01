# review-overlays

- 目标：修掉 2026-12-01 多角度审查在容器查询、scroll-snap、device、overlay-errors、overlay-debug-borders 代码里发现的问题
- 验收：下列各条按实测处理完（修复配对照测试，或写进 limitations/roadmap，或判定不改并写明依据）；相关测试、lint、typecheck 通过
- 状态：进行中
- 负责会话：review-overlays（worktree review-overlays-927e74）
- 基准版本：Chrome 159.0.8154.13
- 开始：2026-12-01　最后更新：2026-12-01

## 审查发现

行号以 dev/0.6.0 的 cd499fef 为准，`overlay/` = `packages/devtools-anywhere/src/cdp-agent/domains/overlay/`。

### 中
O1. WCO 命令在 fanOut 里（`overlay/overlay.ts:326-334`、`:749-755`），并入的沙箱 iframe 会再画一条标题栏；子代理（`childTargets.parentMerged`）只结束检查模式与高亮、不画。补对照测试。
O2. 常驻叠加层缺配置时每帧抛错、整个重画循环停掉（`overlay/tools.ts:334-353` 的 `set` 不校验，`:252-259,276-318` 的 `draw` 无 try；`highlights/container-query.ts:89`、`highlights/scroll-snap.ts:349`）。`set` 里用 `params.ts` 的 mandatory/deserialize 校验数组与各条目 config，与 Chrome 的 -32602 对齐；`draw()` 单条目出错不影响其他条目与下一帧调度（review-geometry-grid-flex 卡 F14 也指向这里，以本卡为准）。
O3. 大容器上被查询后代每秒整棵重算（`highlights/container-query.ts:52-70`、`core/style/container-query.ts:136-153`），body/html 设 container-type 时每秒一次长任务。改为失效驱动、切片或设上限。需实测规模。
O4. `setShowScrollBottleneckRects` 归为做不到可能不对（`domains/stubs.ts:66`、`docs/limitations.md:367`）：探针已记 passive 标志（`probe/index.ts:519`），阻塞 touch/wheel 监听区域可近似。先实测 Chrome 画哪几类区域，再按「部分能做看核心效果」重判。

### 低
O5. 常驻层、铰链、WCO 在 `Overlay.enable` 之前就画（`tools.ts:334-433`、`overlay.ts:749`）。实测 Chrome 后补检查或推迟。
O6. scroll-snap 在 CSS zoom 下单位混用（`scroll-snap.ts:273-298,327-330,187-192`）：scroll-padding/scroll-margin 没乘 zoom，滚动条取整假设整像素。需实测，补 zoom 用例。
O7. RTL 根元素的视口滚动条一律按右侧（`scroll-snap.ts:230,202`）。需实测 `<html dir=rtl>`。
O8. `scroll-padding` 用 min/max/clamp 时被逐项相加（`scroll-snap.ts:14-19`）。
O9. 容器查询 `lineStyle` 省略规则与 Blink 不同（`container-query.ts:73-76`），复用 scroll-snap 的 `isTransparent`。
O10. 容器自身或祖先 `display:none` 时仍列出被查询后代（`core/style/container-query.ts:143-151`）；未分配 slot 的 light 子元素同理。
O11. WCO 打开时常驻层和铰链照画（`overlay.ts:403-422`、`tools.ts:312-316`）。需实测 Chrome 是否同屏只有一个模式。
O12. `checkWindowControls`（`overlay.ts:337-357`）与 `params.ts` 反序列化规则不一致（报错顺序、非对象时的错误文本）；改用 deserialize 并加 boolean。
O13. 刘海圆角上限 `Math.min(w,h)/2`（`highlights/device.ts:64`）可能应为整数除法。用奇数短边对照用例验证。
O14. 卡片：容器查询、scroll-snap、device、errors、debug-borders 卡里的提交号换成 dev/0.6.0 上的；`overlay-errors.md` 正文三条差异仍是「待定/待实测」、进度「已完成：无」，按实际补全；`overlay-debug-borders.md` 范围外条目（ui-entries 冒烟测试缺 `DevtoolsAnywhere`）「决定」为空，处理或另开卡；`overlay-scroll-snap.md` 范围外两句（flex 滚动条测试、去掉 `overflow:hidden`）已过时。

## 进度

- 下一步：逐条实测、写会失败的对照测试、修复
- 卡住：无
- 已完成：无
