# review-input

- 目标：修掉 2026-12-01 多角度审查在 input-pointer-leave 相关代码里发现的问题
- 验收：下列各条按实测处理完（修复配对照测试，或写进 limitations/roadmap，或判定不改并写明依据）；相关测试、lint、typecheck 通过
- 状态：进行中
- 负责会话：review-input
- 基准版本：159.0.8154.13
- 开始：2026-12-01　最后更新：2026-12-01

## 审查发现

行号以 dev/0.6.0 的 cd499fef 为准，主文件 `packages/devtools-anywhere/src/cdp-agent/domains/input/input.ts`。「读码确认」指我们这边的路径已确认，Chrome 侧多数仍要实测。

### 中
1. 新进入的文档或 shadow 根在派发边界事件时还没被监听（`:407-409` 先派发后 `watch()`，`:145-164`）：第一次进入 iframe/shadow 树时，页面在 over/enter 监听器里同步移除被悬停元素会漏掉。建议把 `watch()` 挪到派发前。读码确认。
2. 移除记录事后处理（`:125-139`），同批「先移除祖先、再移出目标」会得到已脱离的接替者，丢 leave、多发 enter。建议接替者脱离时继续向上找连接的节点，或单 observer 保证全局顺序。读码确认，Chrome 序列需实测。
3. 用了页面的 `MutationObserver`（`:154,160-161,388`），没走 `core/natives.ts` 的 newObserver/observe/takeRecords/disconnect；zone.js 等能看到。读码确认。
4. enter/leave 与 click 的祖先链沿 light 树（`ancestry`，`:322-328`，用于 `:346-350,484-485,554`），Blink 用扁平树（slot、wrap 收不到 enter/leave；click 共同祖先不同）。需实测。

### 低
5. 多个 observer 的记录不按全局时间顺序处理（`:147-150,388`）。
6. 前一组边界事件的监听器移除节点后仍向脱离节点派发（`:359-366,408`）；Blink 先查 IsInDocument。需实测。
7. 指针事件字段：over/out/enter/leave 的 `button` 应为 -1、按住时 `pressure` 0.5、`detail` 取了 clickCount（`:283-312`）。需实测。
8. 触摸在视口外抬起时悬停数组层级错位（`:604`，`[target]`）。
9. 会话结束后 MutationObserver 与悬停、按下状态不释放（`registerInput` 无 `session.onReset`，`:107-123`）。
10. 按下所在 iframe 被移除再插入后仍捕获（`:215-220`）。需实测。
11. `removals` 每个被移除节点 × 目标都重算 `ancestry`（`:125-139`），大批量替换开销大。
12. 卡片 `work/final-review/input-pointer-leave.md:79` 一节过时（shadow 树移除已实现，处理栏缺 4af5ff56）；卡片里的提交号要换成 dev/0.6.0 上的哈希。

第 2、4 条落地后，考虑在 limitations 补「被移除节点的接替者只能根据 MutationObserver 记录事后判断」。

## 进度

- 下一步：逐条实测、写会失败的对照测试、修复
- 卡住：无
- 已完成：无
