---
name: compact-switch
description: 压缩上下文并原样恢复极简指针记忆
---

- 对话首次使用时，先调 `compact_switch_status` 存极简三要素：`role`（角色，中英文均可）、`docs`（文档/地图路径数组，每条写明「用途: 路径」防压后不认识）、`goal`（一句话目标）；可分批记录也可跳过，空白项不显示。
- 同阶段用 `docs` 追加去重，换阶段用 `replaceDocs` 列全有效入口（含沿用项），二选一，空数组清空。`keep` 整段替换，省略保留。简记用户决定、版本、在途回执键、待答 ID 和下一步。路径标用途，正文留在文件里。
- 上下文水位高或旧记录无用时，收尾当前步骤后自调 `compact_switch_compact`，可同时更新入口和补充，禁让用户手敲 `/compact`。压后未见恢复卡时调 `compact_switch_status({ restore: true })`。
