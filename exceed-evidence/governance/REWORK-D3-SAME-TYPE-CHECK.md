# GOV-D3 同型自查清单（返工证据，2026-12-14）

背景：本批给 `CustomizationService` 新增必填构造参数
`governance: CustomizationGovernanceService`，`McpModule` 未同步注册导致
MCP 网关启动即死（J1、X-S7、本批三度同型）。本清单逐一核本批全部新增
必填构造参数的全部构造点。

## 本批新增服务与构造参数

| 类 | 构造参数 | 参数来源 |
| --- | --- | --- |
| CustomizationGovernanceService（新） | authorization: AuthorizationService、gates: FeatureGateService、schema: AppSchemaService | 三者均为既有服务 |
| CustomizationService（改） | authorization（既有）＋ governance: CustomizationGovernanceService（新增必填） | 本批新类 |
| TenantCustomizationGovernanceController（新） | service: CustomizationGovernanceService | DI |
| CustomizationGovernanceController（新） | service: CustomizationGovernanceService | DI |

## 构造点逐核（grep 实测，2026-12-14 返工时点）

| 构造点 | 核查方法 | 结果 |
| --- | --- | --- |
| AppModule（apps/api/src/main.ts） | providers 全表读回 | CustomizationService 与 CustomizationGovernanceService 均在册 ✓ |
| McpModule（apps/api/src/mcp.ts） | providers 读回 | 返工前缺 CustomizationGovernanceService（D3 本体）；返工已补（providers 第 157 行）＋网关实启验证 ✓ |
| worker（apps/api/src/worker.ts） | grep "Customization" | 无任何引用，非消费者，不需接线 ✓ |
| 测试进程内手工构造 | grep -rn "new CustomizationService( / new CustomizationGovernanceService(" apps packages test tools（除 node_modules/dist） | 零命中——全部构造均经 Nest DI，无第三类构造点 ✓ |
| McpModule 内治理服务自身依赖 | 对照 mcp.ts providers | AuthorizationService／FeatureGateService／AppSchemaService 均已在册，无连锁缺失 ✓ |
| 两控制器在两模块的 controllers 登记 | main.ts／mcp.ts controllers 读回 | 两模块均登记 TenantCustomizationGovernanceController 与 CustomizationGovernanceController ✓ |

## 网关实启验证（不只看 DI）

- 返工后以 gov 栈 env 实启 `apps/api/dist/mcp.js`（PORT=3141）：
  进程 pid 3716661、cwd=/root/dev/suzubase-gov（验属后才动），
  `GET /health` 返回 `{"status":"ok","database":"connected"}`，
  启动日志含 `SuzuBase MCP gateway listening on 3141` 与
  `Nest application successfully started`；验证后按确切 PID＋cwd 验属单杀。
- 下游复证：J3 seg1/2/3 三文件在返工后复跑全过（68 测合跑 0 失败，
  见 rework-d1-j3-run.log）。
