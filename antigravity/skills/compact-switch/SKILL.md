---
name: compact-switch
description: 压缩上下文并原样恢复进展
---

- 上下文水位高或旧记录无用时，收尾当前步骤后自调 `compact_switch_compact`，禁让用户手敲 `/compact`。
- `goal` 与 `constraints` 跨次常驻，仅初设或用户明确变更时更新。推进中只把后续所需写入 `keep`。
