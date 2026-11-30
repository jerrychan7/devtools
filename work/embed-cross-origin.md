# embed-cross-origin

- 目标：决定跨域 `<embed>` 文档作为子目标这一项的去向：做，或从 roadmap 移进 limitations
- 来由：0.4.0 清单组 8（跨域 iframe 里 `DOM.scrollIntoViewIfNeeded` 继续滚动父页）的遗留「跨域 `<embed>` 没做」
- 验收：无代码改动时：limitations 与 roadmap 中英文已同步
- 负责会话：<未领取>
- 基准版本：<开工时填>
- 开始：<未开始>　最后更新：2026-11-25

## 复现与截图

截图不入库，只记生成步骤；随时可在无头 Chrome for Testing（基准版本）下重新生成。

- 测试页：<实测时补>
- Chrome 截图：<实测时补>
- 我们的截图：<实测时补>

## 差异

以下是开卡时已知的差异（来自 roadmap），都还没有实测；实测后按模板补全各字段，并补上新发现的差异。

### 跨域 `<embed>` 的文档不作为子目标
- Chrome：<待实测>
- 我们：找不到它的窗口（无 contentWindow，跨域读不了 frameElement），排除法因子窗口按插入顺序排列而不可靠
- 用户可感知：<待实测>
- 能否做、成本：<待评估>
- 做错的代价：<待评估>
- 推荐：<待评估>
- 处理：<待定>
- 决定：

### 跨域 `<embed>` 里的 `scrollIntoViewIfNeeded` 不滚动父页
- Chrome：<待实测>
- 我们：不滚动。转发走 frame 链接：父页只在已链接的 owner 上收 `DevtoolsAnywhere.scrollParent`（`frame-links/parent.ts` 的 `end.onMessage`），跨域 `<embed>` 从未链接，所以不转发（读代码得出，未实测）
- 用户可感知：<待实测>
- 能否做、成本：随上一条：链接上了就自动可用，不需要单独实现
- 做错的代价：<待评估>
- 推荐：随上一条处理
- 处理：<待定>
- 决定：

## 进度

- 下一步：实测：确认子窗口顺序在基准版本下仍不可靠，再定是否算 JS 做不到
- 卡住：无
- 已完成：无
