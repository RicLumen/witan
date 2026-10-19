# Witan P3-R2：MCP Smoke 异常处理补修任务书

- 编制日期：2026-10-19
- 项目：RicLumen/witan
- 补修基线：`main` / `b85664ecb0796764dac70836bfe495a3e774d90b`（P3 PR #3 已合并）
- 来源：P3-R1 独立评审，问题 `GOV-P3-R1-01` / `GOV-P3-R1-02`
- 严重程度：P2 × 2；现有运行时协议与 Provider 逻辑未发现由此引起的回归
- 目标：使 Smoke Test 的最终结果判定和子进程清理在已复现的异常场景下正确失败、及时退出、避免后代残留

## 1. 范围与禁止事项

允许修改 `scripts/test-mcp-client.mjs`、`scripts/test-mcp-client.test.ts` 和必要的独立测试替身/开发文档。若确有必要可在 `scripts/` 新增最小的通用进程管理辅助模块，必须保持公开的 `runSmoke` 调用约定。优先限定到两项问题，不改生产代码逻辑。

禁止修改 `src/deliberation/`、`src/consensus/`、`src/providers/`、`src/mcp/` 的业务行为，CLI/MCP 默认 v1、Host 默认 v2、MCP Schema、版本 0.3.2、lockfile、历史 Tag、原有 71 项问题状态均保持不变。不得使用真实模型/API 密钥，不执行发布。

## 2. GOV-P3-R1-01：错误状态不可被晚到响应覆盖

### 原因

当前 stdout 解析器读取同一个 chunk 中的多行：合法最后响应先 resolve 并清理 pending，随后非法 JSON 调用 `fail()` 时没有 pending 可 reject。主流程仍能设置 `passed=true` 并打印成功。

### 修复契约

1. `failure` 必须是一次性、粘性的全局失败状态：首次错误保留；无 pending 时同样必须使整次 smoke 失败。
2. 所有 stdin/stdout、子进程退出、超时与 Abort 错误都汇入相同失败通路；后续合法响应不能覆盖既有失败。
3. 只有在最后响应校验完成、stdout 流已结束且剩余缓存合法、MCP 退出及清理流程完成之后，才允许输出 `MCP smoke passed`。
4. 不允许 `passed=true` 成为绕过晚到错误的条件；错误处理需同时覆盖最后一条合法响应和畸形行在同一 chunk、跨 chunk 的情况。
5. 必须检查流尾未终止的非空数据；明确遇到额外 JSON-RPC 消息（例如不匹配 id）时的严格性策略，至少非法 JSON 不能被忽略。
6. 清理失败不能被成功结果吞掉。若运行和清理均失败，保留首个主错误，同时报告清理错误。

### 最低回归

- 合法最后响应 + 同一个 `stdout.write` 里的 `INVALID AFTER FINAL\n`：`runSmoke` reject；独立 CLI 执行退出非零；不出现成功文案。
- 合法最后响应 + 下一次 `stdout.write` 的非法行：同上。
- 最后响应后仍存在无换行的非空残余：不得静默成功。
- 原有正常 v1/mock 路径仍成功；请求中的早期非法 JSON、服务提前退出和 `failed` 状态仍正确失败。

## 3. GOV-P3-R1-02：版本预检与 MCP 全生命周期进程组回收

### 原因

当前 `--version` 预检使用 `execFile`，MCP 使用普通 `spawn`，超时升级主要针对直接子进程。继承 stdout/stderr 的后代能够在父进程死亡后保留管道，导致 `close` 不触发；版本预检的后代也可能在正常检查后存活。

### 修复契约

1. 对版本预检和 MCP 启动统一采用有期限、可取消、受管的进程生命周期；正常结束、异常结束、超时及外部 Abort 都经过清理。
2. 本项目当前 CI 目标为 Linux。对 POSIX 使用独立进程组（如 `spawn` 时 `detached: true`），回收阶段针对进程组发信号（例如 `process.kill(-pid, signal)`），而不只是 `child.kill()`。
3. 采用 EOF/温和终止 → 受限等待 → SIGKILL 的有界升级策略；父进程提前退出仍须考虑进程组内残留后代。
4. 对 `--version` 检查也必须完整回收后代，且强制限定 stdout/stderr 大小，不允许无限缓冲。
5. 最终退出不依赖后代自然关闭继承管道；即使超时/资源清理失败，也须将问题明确作为失败结果交给调用者，而非让 Node 宿主永久挂起。
6. 处理 `ESRCH`（目标已退出）与其他 kill 错误时不要掩盖真实失败。对不属于同一进程组、主动执行 `setsid` 脱离管理的进程，不做未经验证的完全回收承诺。
7. 其他操作系统的支持要显式限定；不要假定负 PID 进程组发送信号在 Windows 可用。若 CI 保持 Linux-only，文档可明确测试限制。

### 最低回归

- MCP 替身衍生继承 stdout/stderr 的孙进程，父进程不响应 initialize 且忽略 SIGTERM：到期失败，Node 宿主在有界时间内自行退出，已知后代 PID 消失，临时配置被删除，不依赖外部看门狗完成清理。
- `--version` 替身衍生后台子进程（包含继承和主动关闭 stdio 两种场景）：预检失败或正常完成后均不得留下同组后代进程。
- 外部 Abort / 提前退出 / spawn error：退出码与错误消息准确、清理不泄漏。
- 正常 CLI/MCP smoke 成功；Mock 5 次调用、partial、无行动项、默认 v1 等契约不变。

## 4. 执行顺序

1. 从合并后的 `main` 开新分支 `fix/p3-smoke-lifecycle`；不要在旧 P3 分支上继续开发。
2. 先把独立 Review 的两个最小反例转成自动化回归，证明修复前确实失败。
3. 修复 sticky failure / finalization 时序，并独立验证 R1-01。
4. 统一 `--version` 与 MCP 进程组生命周期，验证 R1-02。
5. 执行原有测试与严格质量门：
   ```bash
   npm ci
   npm test -- --maxWorkers=2
   npx tsc --noEmit
   npm run build
   git diff --exit-code -- dist/
   test -z "$(git ls-files --others --exclude-standard -- dist/)"
   node scripts/test-mcp-client.mjs
   git diff --check
   ```
6. 使用真实 GitHub Actions 跑新分支 PR，在最终 HEAD 上复核两条故障反例及 CI 成功记录。

## 5. 交付和验收

交付：补修提交、增量回归测试、`docs/reviews/` 下遵守项目命名规范的补修复核记录或经 Review 认可的等效文档、独立 PR 和对应 CI Run URL。新的两项治理问题应按单独 ID 记录，避免擅自修改原有 71 项历史问题结论。

**允许合并的条件**：两项反例在修复前可复现、修复后能稳定通过；新增负例确实可以令测试失败；全量回归、类型、构建、dist 一致性与 PR CI 通过；最终 HEAD 经过独立 Review；无已知进程残留；代码改动限定在测试工具范围。

**停止条件**：任何子进程残留、无法按期限自行退出、晚到解析错误仍可误报成功、或导致生产业务模块变化，均须停下并复核。不要将“CI 当前绿色”替代上述异常路径验证。
