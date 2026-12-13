# J1 EFFICIENCY-LOG

- 候选：7b4948c8b56b12ba2d7197c88b96deeaea39dd17（exceed/j1，基准 main bb1811a）
- 记录时间：2026-12-14 00:05 JST

## 时间线（约）

- 段1（数据/API/解析/强制/Gate）：定向 5 轮迭代收敛（迁移 id 默认值、C5 保持语义、heredoc 引号事故改文件+scp）。
- 段2/3（Web）：一次写成 + browser 定向 8 轮迭代收敛（設定 exact 匹配、reload 改新上下文、selector-options 按调用者可见范围、行 id UUID、必填字段锁死——后两项为面板真缺陷）。
- 终验排队：共享 sbb4 栈被 §7 线连续占用约 3.7 小时（17:52→21:35），其中约 40 分钟为本线自有僵尸进程误判（见下）。
- browserup 挂起 1.5 小时（见下）后人工按 PID 解开。
- db 全量 22 失败 → 诊断定位 J1 自有回归（isUsable）。

## 低效点与教训

1. **自僵尸进程误判栈忙（约 40 分钟）**：早期 seg3 的 SSH 会话留下一个 bash -c 进程，其命令行含 "node --test" 字面文本，runner 的 `pgrep -f "node --test"` 永远命中它。教训：等待判据应排除自身会话祖先链，或按 cwd/端口判栈占用；长命令的远程 shell 退出须读回确认（process.kill 返回 failed 时不得假设已死）。
2. **browserup 管道挂起（约 1.5 小时）**：sbb4-browserup.sh 新启 vite 后其 bash 在 do_wait 等待 vite 子进程不退出，经 `| tail` 调用时整条流水线挂死；按精确 PID 杀 browserup bash 后 vite/stub 无恙、脚本正常收尾。属既有 harness 缺陷（非 J1 代码），建议主线排修：vite 启动后加 disown/setsid 或脚本尾部显式 exit。
3. **手动构造点盘点不全（本批最贵教训）**：给 RecordService 加必填构造参数后，只按当时 grep 到的构造点补线，漏了 automation 执行所经的实例路径——类型上构造参数必填本应让漏线在编译期暴露，但该路径的实例来源未被 tsc 拦住（DI/工厂构造）。教训：给核心服务加必填依赖时，须以「全仓构建 + 全量套件」为唯一收敛证据，定向测试全过不代表构造面完整；本批终验 db 全量正是为此兜底，代价是发现得晚。
4. **对齐复证配方偏差**：runner 首版把对齐复证接在 db 全量之后同栈跑（脏 DB），4 项全红后才按正配方（fresh stackup + worker）重跑——runner 模板应直接内置正配方（J2 align 脚本即正本）。
5. **长轮询被 SIGTERM 反复打断**：本线 exec 长 sleep 多次被运行时杀掉，改短查 + 状态读回更稳。

## 数字

- 定向：db j1 7/7、migration、gate1-openapi 同轮 PASS；browser j1 1/1。
- 全量 browser：61 测 58 过，失败恰为基线 {DS-1、Gate 1、B2G-W6}。
- 全量 db：905 测 883 过 22 败（基线 3 名义一致＋对齐 5＋同根因新失败簇 12＋文件级 2；详见 REVIEW-PACKAGE）。
- audit-integrity 本体：sample 25（seed 0.20261123），1 败 = history-vs-revision（B2B-P3-4 本体，不销项）。
