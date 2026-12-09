# v2 多明细隔离验收（合成数据）

基线 `7513b4300ab7b51b0f062a2e576a1b74a50e2599`。只在隔离 SQLite 和环回地址运行，不连接生产库。

```sh
pnpm install --frozen-lockfile
npm run typecheck
npm test
npm run build
PLAYWRIGHT_CHROMIUM_EXECUTABLE=/path/to/chromium node scripts/v2-synthetic-repair.mjs
```

若不设置 `PLAYWRIGHT_CHROMIUM_EXECUTABLE`，脚本尝试本地 `@sparticuz/chromium`。脚本使用临时 SQLite、随机回执业务号与 127.0.0.1:3618。账号、项目、供应商、签收人、语句均为合成数据。

验收断言：10 笔跨两个项目的成本和现金逐笔与独立 SQL 相等；65/20/45 现金流出 6500 分；员工首次报销成功；切换项目后的迟到提取不覆盖页面；两条 6500+1000 分明细可编辑与审批；审批前正式账无新增；审批后两条 `item_line` 与一条 7500 分成本事件关联同一业务号；重复决定回放不新增；管理角色没有金额字段；同账号两个真实标签页触发版本冲突；撤权后旧页面的接口请求 403。

迁移演练使用 `migrateEditableItems`：只将 editing/returned 的旧单行草稿补充 `items:[...]`，保留原文和顶层字段，版本加一；pending/approved 保持原样，由兼容读取处理。同一个隔离数据库连续运行全量、增量与重跑。`rollbackEditableItems` 只还原转换后未再编辑的草稿，回退版本仍递增；已改动草稿、新业务、账本事件、审计和回执都不删除。脚本在新增多明细过账后做最新 SQLite 在线备份，并在隔离恢复库核对两项目现金/成本逐分、业务号与明细关联；业务号经事件的 `doc_id` 联结核对，而非假定两个 ID 相同。

**回退边界**：不能直接用不认识 `items[]` 的旧 v2 可执行程序继续编辑新草稿。回退应关闭 v2 写入口，保留含新增流水的最新数据库与本版兼容读取代码；旧快照仅供比对，不能覆盖新增账。恢复后重新开放前需要逐笔核对业务号与余额。本脚本未对真实历史库或生产切换执行迁移。
