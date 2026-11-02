---
type: guide
status: draft
owner: RicLumen
last_verified_at: 2026-10-19
applies_to: main d6f552b and explicitly named historical verification baselines
---

# 评审问题台账

本页逐条映射保留报告中的原始问题。**状态只在所列证据和基线范围内成立**；没有把整个项目、真实模型 E2E 或所有历史问题标为通过。原报告与失败记录不改写。

## 计数与口径

原始问题共 **71 条**：Slice 1 为 20、Slice 2 为 7、联合复核独立新增 2、v2 设计为 17（首轮 11 P1 + 5 P2，第二轮独立新增 A=0 边界 1 项）、v2 实现为 25。复核中的同号残余与回归作为同一问题后续证据，不重复计数；N01/N02 与设计 R2-10 的新边界单独计数。

| 状态 | 数量 |
| --- | --- |
| open | 0 |
| fixed-unverified | 13 |
| verified | 50 |
| deferred | 7 |
| not-applicable | 0 |
| needs-verification | 1 |

verified 的 Slice 1/2 项由历史专项复核及本轮实际执行的命名回归支持；v2 实现项保留 R2/R3/R4 对应的历史基线，不因本轮一般回归通过扩大验证范围。设计第二轮原文已从 Git 历史恢复：四项通过只证明对应设计文本，其余十二项部分通过；后续文本修订和新增 A=0 边界仍缺设计第三轮针对性复核，不直接标 verified。

CV2-D 的 R01..R11 对应原 P1-01..P1-11，R12..R16 对应原 P2-01..P2-05，R17 对应设计 R2-10 中明确独立新增的 A=0 边界。CV2-I 的 R-03/R-22 原分级为 P1，R2 对剩余路径重分级为 P2，原分级不改写。状态语义见[评审流程](../development/review-process.md)。

## Slice 1

| 唯一 ID / 原编号 | 问题摘要 / 原严重度 | 首报 | 修复 commit / 依据 | 最近针对性验证 | 状态 | 限制与范围 |
| --- | --- | --- | --- | --- | --- | --- |
| <a id="s1-r01"></a>S1-R01 / R01 | 研讨角色通过 CLI 获得执行权限，且共享工作区 / P1 | [S1 R1](slice-01/round-01.md) | [42d8cec](https://github.com/RicLumen/witan/commit/42d8cec6c3b486f76e90bc364b9814b3c0620850) | [R2 未通过](slice-01-02/round-02.md)；[当前回归](../../src/providers/cli/cli-r2.test.ts) @d6f552b | verified | 通过收缩准入关闭：CLI 仍非零工具，不表示已实现安全 CLI 审议。 |
| <a id="s1-r02"></a>S1-R02 / R02 | cross-exam 排除了当前列表中的自己，却通过 history 原样发回自己的回答 / P1 | [S1 R1](slice-01/round-01.md) | [8972889](https://github.com/RicLumen/witan/commit/8972889874e38e106e2bce5b205e1d149e428fb8) | [R2 通过 @5d0d7dd](slice-01-02/round-02.md)；[当前回归](../../.review-slice12-r2.test.ts) @d6f552b | verified | 限所列历史复现与现有 mock/替身回归；非真实账户 E2E。 |
| <a id="s1-r03"></a>S1-R03 / R03 | 任一运行期调用失败会终止整场 deliberation，其他调用继续在后台执行 / P1 | [S1 R1](slice-01/round-01.md) | [8972889](https://github.com/RicLumen/witan/commit/8972889874e38e106e2bce5b205e1d149e428fb8) | [R2 通过 @5d0d7dd](slice-01-02/round-02.md)；[当前回归](../../.review-slice12-r2.test.ts) @d6f552b | verified | 限所列历史复现与现有 mock/替身回归；非真实账户 E2E。 |
| <a id="s1-r04"></a>S1-R04 / R04 | 已被标记 excluded 的特殊角色仍必选，而且到使用时才报错 / P1 | [S1 R1](slice-01/round-01.md) | [8972889](https://github.com/RicLumen/witan/commit/8972889874e38e106e2bce5b205e1d149e428fb8) | [R2 通过 @5d0d7dd](slice-01-02/round-02.md)；[当前回归](../../.review-slice12-r2.test.ts) @d6f552b | verified | 限所列历史复现与现有 mock/替身回归；非真实账户 E2E。 |
| <a id="s1-r05"></a>S1-R05 / R05 | 缺少 API key 在 provider 构造时抛错，绕过可用性降级 / P1 | [S1 R1](slice-01/round-01.md) | [8972889](https://github.com/RicLumen/witan/commit/8972889874e38e106e2bce5b205e1d149e428fb8) | [R2 通过 @5d0d7dd](slice-01-02/round-02.md)；[当前回归](../../.review-slice12-r2.test.ts) @d6f552b | verified | 限所列历史复现与现有 mock/替身回归；非真实账户 E2E。 |
| <a id="s1-r06"></a>S1-R06 / R06 | quota 配置完全未进入调度，退避无法替代配额预算 / P1 | [S1 R1](slice-01/round-01.md) | [42d8cec](https://github.com/RicLumen/witan/commit/42d8cec6c3b486f76e90bc364b9814b3c0620850) | [R2 未通过](slice-01-02/round-02.md)；[当前回归](../../src/deliberation/scheduler-r2.test.ts) @d6f552b | verified | 本条回归只覆盖当时已走调度器的入口。直接 CLI v2 随后已注入共享调度器（[CLI-V2-SCHEDULER](../development/known-issues.md)，PR #13/#15）；不把该回归当成分布式限额的验收。 |
| <a id="s1-r07"></a>S1-R07 / R07 | 返回的行动项来自未核验草稿，决策者否决也不更新 / P1 | [S1 R1](slice-01/round-01.md) | [8972889](https://github.com/RicLumen/witan/commit/8972889874e38e106e2bce5b205e1d149e428fb8) | [R2 通过 @5d0d7dd](slice-01-02/round-02.md)；[当前回归](../../.review-slice12-r2.test.ts) @d6f552b | verified | 限所列历史复现与现有 mock/替身回归；非真实账户 E2E。 |
| <a id="s1-r08"></a>S1-R08 / R08 | 核验通过和置信度靠子串猜测，问题及分歧被固定清空 / P1 | [S1 R1](slice-01/round-01.md) | [42d8cec](https://github.com/RicLumen/witan/commit/42d8cec6c3b486f76e90bc364b9814b3c0620850) | [R2 未通过](slice-01-02/round-02.md)；[当前回归](../../src/deliberation/output-r2.test.ts) @d6f552b | verified | 只验证结构和错误传播，不证明模型结论正确。 |
| <a id="s1-r09"></a>S1-R09 / R09 | Gemini transport 静默忽略用户配置的 base_url / P1 | [S1 R1](slice-01/round-01.md) | [8972889](https://github.com/RicLumen/witan/commit/8972889874e38e106e2bce5b205e1d149e428fb8) | [R2 通过 @5d0d7dd](slice-01-02/round-02.md)；[当前回归](../../.review-slice12-r2.test.ts) @d6f552b | verified | 通过明确拒绝 Gemini base_url 收缩支持范围。 |
| <a id="s1-r10"></a>S1-R10 / R10 | CLI 请求默认无限等待，超时也不保证子进程回收，预检计时器另有泄漏 / P1 | [S1 R1](slice-01/round-01.md) | [42d8cec](https://github.com/RicLumen/witan/commit/42d8cec6c3b486f76e90bc364b9814b3c0620850) | [R2 未通过](slice-01-02/round-02.md)；[当前回归](../../src/providers/cli/cli-r2.test.ts) @d6f552b | verified | 限受控 Linux/POSIX 进程树，不保证任意外部程序。 |
| <a id="s1-r11"></a>S1-R11 / R11 | child.stdin 没有 error 监听，EPIPE 可以绕过 Promise 终止进程 / P1 | [S1 R1](slice-01/round-01.md) | [8972889](https://github.com/RicLumen/witan/commit/8972889874e38e106e2bce5b205e1d149e428fb8) | [R2 通过 @5d0d7dd](slice-01-02/round-02.md)；[EPIPE 回归](../../src/providers/cli/cli-r2.test.ts) @d6f552b | verified | 限所列历史复现与现有 mock/替身回归；非真实账户 E2E。 |
| <a id="s1-r12"></a>S1-R12 / R12 | 匿名化只隐藏部分标签，存在稳定别名和明文身份通道 / P2 | [S1 R1](slice-01/round-01.md) | [8972889](https://github.com/RicLumen/witan/commit/8972889874e38e106e2bce5b205e1d149e428fb8) | [R2 通过 @5d0d7dd](slice-01-02/round-02.md)；[当前回归](../../.review-slice12-r2.test.ts) @d6f552b | verified | 仅有限伪匿名，正文风格和后处理身份仍可见。 |
| <a id="s1-r13"></a>S1-R13 / R13 | 没有配置文件时，默认配置中的环境变量不会展开 / P2 | [S1 R1](slice-01/round-01.md) | [8972889](https://github.com/RicLumen/witan/commit/8972889874e38e106e2bce5b205e1d149e428fb8) | [R2 通过 @5d0d7dd](slice-01-02/round-02.md)；[当前回归](../../.review-slice12-r2.test.ts) @d6f552b | verified | 限所列历史复现与现有 mock/替身回归；非真实账户 E2E。 |
| <a id="s1-r14"></a>S1-R14 / R14 | 显式 --config 路径不存在时静默改用默认参与者 / P2 | [S1 R1](slice-01/round-01.md) | [8972889](https://github.com/RicLumen/witan/commit/8972889874e38e106e2bce5b205e1d149e428fb8) | [R2 通过 @5d0d7dd](slice-01-02/round-02.md)；[当前回归](../../.review-slice12-r2.test.ts) @d6f552b | verified | 限所列历史复现与现有 mock/替身回归；非真实账户 E2E。 |
| <a id="s1-r15"></a>S1-R15 / R15 | 配置验证未守住轮数及参与者唯一性等协议前置条件 / P2 | [S1 R1](slice-01/round-01.md) | [42d8cec](https://github.com/RicLumen/witan/commit/42d8cec6c3b486f76e90bc364b9814b3c0620850) | [R2 未通过](slice-01-02/round-02.md)；[当前回归](../../src/config/config-r2.test.ts) @d6f552b | verified | 限所列历史复现与现有 mock/替身回归；非真实账户 E2E。 |
| <a id="s1-r16"></a>S1-R16 / R16 | CLI 覆盖了配置轮数，converge_early 也没有实现 / P2 | [S1 R1](slice-01/round-01.md) | [8972889](https://github.com/RicLumen/witan/commit/8972889874e38e106e2bce5b205e1d149e428fb8) | [R2 通过 @5d0d7dd](slice-01-02/round-02.md)；[当前回归](../../.review-slice12-r2.test.ts) @d6f552b | verified | 移除 converge_early 声明，不表示实现了自动提前收敛。 |
| <a id="s1-r17"></a>S1-R17 / R17 | 可用性状态缺少认证、配额维度，检查方式与声明不一致 / P2 | [S1 R1](slice-01/round-01.md) | [8972889](https://github.com/RicLumen/witan/commit/8972889874e38e106e2bce5b205e1d149e428fb8) | [R2 通过 @5d0d7dd](slice-01-02/round-02.md)；[当前回归](../../.review-slice12-r2.test.ts) @d6f552b | verified | 只证明预检范围已明示，生成/登录/额度未保证。 |
| <a id="s1-r18"></a>S1-R18 / R18 | 把 /models 当成可用性的硬门槛，误排除可用的兼容端点 / P2 | [S1 R1](slice-01/round-01.md) | [42d8cec](https://github.com/RicLumen/witan/commit/42d8cec6c3b486f76e90bc364b9814b3c0620850) | [R2 未通过](slice-01-02/round-02.md)；[当前回归](../../src/config/config-r2.test.ts) @d6f552b | verified | 限所列历史复现与现有 mock/替身回归；非真实账户 E2E。 |
| <a id="s1-r19"></a>S1-R19 / R19 | anthropic-api 实际选择 OpenAI transport，支持声明与实现不符 / P2 | [S1 R1](slice-01/round-01.md) | [8972889](https://github.com/RicLumen/witan/commit/8972889874e38e106e2bce5b205e1d149e428fb8) | [R2 通过 @5d0d7dd](slice-01-02/round-02.md)；[当前回归](../../.review-slice12-r2.test.ts) @d6f552b | verified | 通过明确拒绝未支持 transport 关闭，不等于新增原生支持。 |
| <a id="s1-r20"></a>S1-R20 / R20 | 行动项解析吞掉失败，并把非法数据包装成可执行任务 / P2 | [S1 R1](slice-01/round-01.md) | [42d8cec](https://github.com/RicLumen/witan/commit/42d8cec6c3b486f76e90bc364b9814b3c0620850) | [R2 未通过](slice-01-02/round-02.md)；[当前回归](../../src/deliberation/output-r2.test.ts) @d6f552b | verified | 显式合法空列表允许；非法结构不得伪装正常。 |

## Slice 2

| 唯一 ID / 原编号 | 问题摘要 / 原严重度 | 首报 | 修复 commit / 依据 | 最近针对性验证 | 状态 | 限制与范围 |
| --- | --- | --- | --- | --- | --- | --- |
| <a id="s2-r01"></a>S2-R01 / R01 | 清理逻辑会删除仍在运行的超时 job，最终结果永久不可查询 / P1 | [S2 R1](slice-02/round-01.md) | [759ba15](https://github.com/RicLumen/witan/commit/759ba15273a369ff15653bfe8a859c3c9408ea4e) | [R2 通过 @5d0d7dd](slice-01-02/round-02.md)；[当前回归](../../.review-slice12-r2.test.ts) @d6f552b | verified | timeout 仍继续执行；进程内完成缓存可淘汰旧任务。 |
| <a id="s2-r02"></a>S2-R02 / R02 | 每个 job 重建调度器，同一参与者的 RPM/RPD 在任务之间完全失效 / P1 | [S2 R1](slice-02/round-01.md) | [759ba15](https://github.com/RicLumen/witan/commit/759ba15273a369ff15653bfe8a859c3c9408ea4e) | [R2 通过 @5d0d7dd](slice-01-02/round-02.md)；[当前回归](../../.review-slice12-r2.test.ts) @d6f552b | verified | 同一 MCP 进程内共享，不是跨进程账户账本。 |
| <a id="s2-r03"></a>S2-R03 / R03 | 宿主关闭 stdio 时直接退出，活动 CLI 子进程没有回收保证 / P1 | [S2 R1](slice-02/round-01.md) | [42d8cec](https://github.com/RicLumen/witan/commit/42d8cec6c3b486f76e90bc364b9814b3c0620850) | [R2 未通过](slice-01-02/round-02.md)；[当前回归](../../src/mcp/mcp-r2.test.ts) @d6f552b | verified | 关闭有期限及错误报告，非任意环境绝对无残留保证。 |
| <a id="s2-r04"></a>S2-R04 / R04 | JSON 解析后没有消息结构校验，单行 `null` 可使整个服务崩溃 / P2 | [S2 R1](slice-02/round-01.md) | [42d8cec](https://github.com/RicLumen/witan/commit/42d8cec6c3b486f76e90bc364b9814b3c0620850) | [R2 未通过](slice-01-02/round-02.md)；[当前回归](../../src/mcp/mcp-r2.test.ts) @d6f552b | verified | 按当前声明的 JSON-RPC/MCP 子集验证，不等于全协议兼容。 |
| <a id="s2-r05"></a>S2-R05 / R05 | MAX_JOBS 无法限制突发任务，完成后也不会恢复到缓存上限 / P2 | [S2 R1](slice-02/round-01.md) | [759ba15](https://github.com/RicLumen/witan/commit/759ba15273a369ff15653bfe8a859c3c9408ea4e) | [R2 通过 @5d0d7dd](slice-01-02/round-02.md)；[当前回归](../../.review-slice12-r2.test.ts) @d6f552b | verified | 并发/缓存上限不是持久存储。 |
| <a id="s2-r06"></a>S2-R06 / R06 | 工具 schema 没有执行校验，非法 effort 可跳过全部辩论，时长边界也会失真 / P2 | [S2 R1](slice-02/round-01.md) | [42d8cec](https://github.com/RicLumen/witan/commit/42d8cec6c3b486f76e90bc364b9814b3c0620850) | [R2 未通过](slice-01-02/round-02.md)；[当前回归](../../src/mcp/mcp-r2.test.ts) @d6f552b | verified | 参数与 ID 校验，不保证自然语言约束可满足。 |
| <a id="s2-r07"></a>S2-R07 / R07 | 已计算 isNotification，但已知方法仍会向通知发送响应 / P2 | [S2 R1](slice-02/round-01.md) | [759ba15](https://github.com/RicLumen/witan/commit/759ba15273a369ff15653bfe8a859c3c9408ea4e) | [R2 通过 @5d0d7dd](slice-01-02/round-02.md)；[当前回归](../../.review-slice12-r2.test.ts) @d6f552b | verified | 通知不回包也不启动工具工作。 |

## Slice 1/2 新增

| 唯一 ID / 原编号 | 问题摘要 / 原严重度 | 首报 | 修复 commit / 依据 | 最近针对性验证 | 状态 | 限制与范围 |
| --- | --- | --- | --- | --- | --- | --- |
| <a id="s12-r01"></a>S12-R01 / N01 | corrected_summary 导致核验 issues 未交给 decider / P1 | [联合 R2](slice-01-02/round-02.md) | [42d8cec](https://github.com/RicLumen/witan/commit/42d8cec6c3b486f76e90bc364b9814b3c0620850) | [N01 专项回归](../../src/deliberation/output-r2.test.ts) @d6f552b | verified | 保留 issues 与原文，不保证 decider 的自然语言判断正确。 |
| <a id="s12-r02"></a>S12-R02 / N02 | CLI provider 自建临时目录未回收 / P2 | [联合 R2](slice-01-02/round-02.md) | [42d8cec](https://github.com/RicLumen/witan/commit/42d8cec6c3b486f76e90bc364b9814b3c0620850) | [N02 资源所有权回归](../../src/providers/cli/cli-r2.test.ts) @d6f552b | verified | 只清理自建目录；调用者拥有的 cwd 保留。 |

## v2 设计

| 唯一 ID / 原编号 | 问题摘要 / 原严重度 | 首报 | 修复 commit / 依据 | 最近针对性验证 | 状态 | 限制与范围 |
| --- | --- | --- | --- | --- | --- | --- |
| <a id="cv2-d-r01"></a>CV2-D-R01 / P1-01 | 投票对象与最终执行对象不同，共识证据在精修后失效 / P1 | [设计 R1](consensus-v2/design/round-01.md) | [79d045c](https://github.com/RicLumen/witan/commit/79d045c2f53d4a2d12ab6386a900eed7785261ab)；[4e93e4a](https://github.com/RicLumen/witan/commit/4e93e4ad67bbcf7c269e07764d2803ff702a85bb) | [设计 R2 部分通过 @79d045c 快照](consensus-v2/design/round-02.md) | fixed-unverified | R2 剩余根因 R2-02/R2-03；后续 4e93e4a 有文本修订，未见设计第三轮针对性复核。 |
| <a id="cv2-d-r02"></a>CV2-D-R02 / P1-02 | 共识分级缺少非空、参与门槛、分母和状态优先级 / P1 | [设计 R1](consensus-v2/design/round-01.md) | [79d045c](https://github.com/RicLumen/witan/commit/79d045c2f53d4a2d12ab6386a900eed7785261ab)；[4e93e4a](https://github.com/RicLumen/witan/commit/4e93e4ad67bbcf7c269e07764d2803ff702a85bb) | [设计 R2 部分通过 @79d045c 快照](consensus-v2/design/round-02.md) | fixed-unverified | R2 剩余根因 R2-01；后续 4e93e4a 有文本修订，未见设计第三轮针对性复核。 |
| <a id="cv2-d-r03"></a>CV2-D-R03 / P1-03 | 打分、top-1 与候选筛选不一致，平票关系也不构成稳定排序 / P1 | [设计 R1](consensus-v2/design/round-01.md) | [79d045c](https://github.com/RicLumen/witan/commit/79d045c2f53d4a2d12ab6386a900eed7785261ab)；[4e93e4a](https://github.com/RicLumen/witan/commit/4e93e4ad67bbcf7c269e07764d2803ff702a85bb) | [设计 R2 部分通过 @79d045c 快照](consensus-v2/design/round-02.md) | fixed-unverified | R2 剩余根因 R2-05；后续 4e93e4a 有文本修订，未见设计第三轮针对性复核。 |
| <a id="cv2-d-r04"></a>CV2-D-R04 / P1-04 | 当前合并规则会丢失方案，合并后无法唯一重算票和角色 / P1 | [设计 R1](consensus-v2/design/round-01.md) | [79d045c](https://github.com/RicLumen/witan/commit/79d045c2f53d4a2d12ab6386a900eed7785261ab)；[4e93e4a](https://github.com/RicLumen/witan/commit/4e93e4ad67bbcf7c269e07764d2803ff702a85bb) | [设计 R2 部分通过 @79d045c 快照](consensus-v2/design/round-02.md) | fixed-unverified | R2 剩余根因 R2-05/R2-06；后续 4e93e4a 有文本修订，未见设计第三轮针对性复核。 |
| <a id="cv2-d-r05"></a>CV2-D-R05 / P1-05 | 固定 cosine 阈值不能直接决定语义等价，聚类规则缺失 / P1 | [设计 R1](consensus-v2/design/round-01.md) | [79d045c](https://github.com/RicLumen/witan/commit/79d045c2f53d4a2d12ab6386a900eed7785261ab)；[4e93e4a](https://github.com/RicLumen/witan/commit/4e93e4ad67bbcf7c269e07764d2803ff702a85bb) | [设计 R2 部分通过 @79d045c 快照](consensus-v2/design/round-02.md) | fixed-unverified | R2 剩余根因 R2-06；后续 4e93e4a 有文本修订，未见设计第三轮针对性复核。 |
| <a id="cv2-d-r06"></a>CV2-D-R06 / P1-06 | 批评者约束在正常场景下就可能无解 / P1 | [设计 R1](consensus-v2/design/round-01.md) | [79d045c](https://github.com/RicLumen/witan/commit/79d045c2f53d4a2d12ab6386a900eed7785261ab)；[4e93e4a](https://github.com/RicLumen/witan/commit/4e93e4ad67bbcf7c269e07764d2803ff702a85bb) | [设计 R2 部分通过 @79d045c 快照](consensus-v2/design/round-02.md) | fixed-unverified | R2 剩余根因 R2-04；后续 4e93e4a 有文本修订，未见设计第三轮针对性复核。 |
| <a id="cv2-d-r07"></a>CV2-D-R07 / P1-07 | “只准新增风险”会让已有风险失去处理机会，精修没有合流契约 / P1 | [设计 R1](consensus-v2/design/round-01.md) | [79d045c](https://github.com/RicLumen/witan/commit/79d045c2f53d4a2d12ab6386a900eed7785261ab)；[4e93e4a](https://github.com/RicLumen/witan/commit/4e93e4ad67bbcf7c269e07764d2803ff702a85bb) | [设计 R2 部分通过 @79d045c 快照](consensus-v2/design/round-02.md) | fixed-unverified | R2 剩余根因 R2-03/R2-04；后续 4e93e4a 有文本修订，未见设计第三轮针对性复核。 |
| <a id="cv2-d-r08"></a>CV2-D-R08 / P1-08 | No silent dismissal 缺少逐项约束，也缺少可引用的最强论点 / P1 | [设计 R1](consensus-v2/design/round-01.md) | [79d045c](https://github.com/RicLumen/witan/commit/79d045c2f53d4a2d12ab6386a900eed7785261ab)；[4e93e4a](https://github.com/RicLumen/witan/commit/4e93e4ad67bbcf7c269e07764d2803ff702a85bb) | [设计 R2 部分通过 @79d045c 快照](consensus-v2/design/round-02.md) | fixed-unverified | R2 剩余根因 R2-02/R2-07；后续 4e93e4a 有文本修订，未见设计第三轮针对性复核。 |
| <a id="cv2-d-r09"></a>CV2-D-R09 / P1-09 | 防作弊与 decide-only 边界缺少可执行约束 / P1 | [设计 R1](consensus-v2/design/round-01.md) | [79d045c](https://github.com/RicLumen/witan/commit/79d045c2f53d4a2d12ab6386a900eed7785261ab)；[4e93e4a](https://github.com/RicLumen/witan/commit/4e93e4ad67bbcf7c269e07764d2803ff702a85bb) | [设计 R2 部分通过 @79d045c 快照](consensus-v2/design/round-02.md) | fixed-unverified | R2 剩余根因 R2-07/R2-10；后续 4e93e4a 有文本修订，未见设计第三轮针对性复核。 |
| <a id="cv2-d-r10"></a>CV2-D-R10 / P1-10 | 最终 schema 缺少决定性状态和校验，不能直接接入 executor 或 v1 parser / P1 | [设计 R1](consensus-v2/design/round-01.md) | [79d045c](https://github.com/RicLumen/witan/commit/79d045c2f53d4a2d12ab6386a900eed7785261ab)；[4e93e4a](https://github.com/RicLumen/witan/commit/4e93e4ad67bbcf7c269e07764d2803ff702a85bb) | [设计 R2 部分通过 @79d045c 快照](consensus-v2/design/round-02.md) | fixed-unverified | R2 剩余根因 R2-01/R2-08；后续 4e93e4a 有文本修订，未见设计第三轮针对性复核。 |
| <a id="cv2-d-r11"></a>CV2-D-R11 / P1-11 | 目前无法兑现发起前预算和运行时硬上限 / P1 | [设计 R1](consensus-v2/design/round-01.md) | [79d045c](https://github.com/RicLumen/witan/commit/79d045c2f53d4a2d12ab6386a900eed7785261ab)；[4e93e4a](https://github.com/RicLumen/witan/commit/4e93e4ad67bbcf7c269e07764d2803ff702a85bb) | [设计 R2 部分通过 @79d045c 快照](consensus-v2/design/round-02.md) | fixed-unverified | R2 剩余根因 R2-09；后续 4e93e4a 有文本修订，未见设计第三轮针对性复核。 对应实现仍有 CV2-I-R01 token/usage 限制。 |
| <a id="cv2-d-r12"></a>CV2-D-R12 / P2-01 | 默认关闭未经校准的自报置信度权重，同时保留人数支持率 / P2 | [设计 R1](consensus-v2/design/round-01.md) | [79d045c](https://github.com/RicLumen/witan/commit/79d045c2f53d4a2d12ab6386a900eed7785261ab) | [设计 R2 通过 @79d045c 快照](consensus-v2/design/round-02.md) | verified | 只验证设计文本，不等于实现已验收。 |
| <a id="cv2-d-r13"></a>CV2-D-R13 / P2-02 | 先取 K 再去重会挤掉多样性，合并后应有补位策略 / P2 | [设计 R1](consensus-v2/design/round-01.md) | [79d045c](https://github.com/RicLumen/witan/commit/79d045c2f53d4a2d12ab6386a900eed7785261ab)；[4e93e4a](https://github.com/RicLumen/witan/commit/4e93e4ad67bbcf7c269e07764d2803ff702a85bb) | [设计 R2 部分通过 @79d045c 快照](consensus-v2/design/round-02.md) | fixed-unverified | R2 剩余根因 R2-09；后续 4e93e4a 有文本修订，未见设计第三轮针对性复核。 |
| <a id="cv2-d-r14"></a>CV2-D-R14 / P2-03 | 用可验证进展取代“分歧每步单调减少”的绝对要求 / P2 | [设计 R1](consensus-v2/design/round-01.md) | [79d045c](https://github.com/RicLumen/witan/commit/79d045c2f53d4a2d12ab6386a900eed7785261ab) | [设计 R2 通过 @79d045c 快照](consensus-v2/design/round-02.md) | verified | 只验证设计文本，不等于实现已验收。 |
| <a id="cv2-d-r15"></a>CV2-D-R15 / P2-04 | 将召集授权、协议选择和成本预览落实为 host 契约 / P2 | [设计 R1](consensus-v2/design/round-01.md) | [79d045c](https://github.com/RicLumen/witan/commit/79d045c2f53d4a2d12ab6386a900eed7785261ab) | [设计 R2 通过 @79d045c 快照](consensus-v2/design/round-02.md) | verified | 只验证设计文本，不等于实现已验收。 |
| <a id="cv2-d-r16"></a>CV2-D-R16 / P2-05 | 审计应能重放聚合，hash_chain 由 host 计算 / P2 | [设计 R1](consensus-v2/design/round-01.md) | [79d045c](https://github.com/RicLumen/witan/commit/79d045c2f53d4a2d12ab6386a900eed7785261ab) | [设计 R2 通过 @79d045c 快照](consensus-v2/design/round-02.md) | verified | 只验证设计文本，不等于实现已验收。 实现审计仍有 CV2-I-R19 限制。 |
| <a id="cv2-d-r17"></a>CV2-D-R17 / R2-10 | 最终零赞成票仍可获共识（设计 R2 独立新增边界） / P1 | [设计 R2](consensus-v2/design/round-02.md) | [4e93e4a](https://github.com/RicLumen/witan/commit/4e93e4ad67bbcf7c269e07764d2803ff702a85bb) | [设计 R2 新发现；后续文本修订](consensus-v2/design/round-02.md) | fixed-unverified | A=0 边界是首轮未识别的新问题；相邻独立支持条件仍关联 CV2-D-R09。实现 CV2-I-R21 有局部通过证据，不代替后续设计复核。 |

## v2 实现

| 唯一 ID / 原编号 | 问题摘要 / 原严重度 | 首报 | 修复 commit / 依据 | 最近针对性验证 | 状态 | 限制与范围 |
| --- | --- | --- | --- | --- | --- | --- |
| <a id="cv2-i-r01"></a>CV2-I-R01 / R-01 | 名义估算、token 上界和两层预留均未实现，配置的预算上限无效 / P1 | [实现 R1](consensus-v2/implementation/round-01.md) | [17832a8](https://github.com/RicLumen/witan/commit/17832a872f122843447cd23538a8d51b43bcfc72)（部分） | [R2 未通过 @ff41cc5](consensus-v2/implementation/round-02.md) | deferred | L1：真实 usage/输出上限/尝试预算仍未闭环；共享重试已改也不足以解决 token 计费问题。 范围排除依据见[R3 任务书](consensus-v2/implementation/briefs/review-brief-v2-r3.md)。 |
| <a id="cv2-i-r02"></a>CV2-I-R02 / R-02 | v2 准入没有落实 zero-tool 要求 / P1 | [实现 R1](consensus-v2/implementation/round-01.md) | [17832a8](https://github.com/RicLumen/witan/commit/17832a872f122843447cd23538a8d51b43bcfc72) | [R2 通过 @ff41cc5](consensus-v2/implementation/round-02.md) | verified | R3/R4 未重审本项；当前全量回归不是新的逐路径独立复核。 |
| <a id="cv2-i-r03"></a>CV2-I-R03 / R-03 | Phase 2 将弃权计入 quorum，且弃权分支绕过完整票面校验 / P1 | [实现 R1](consensus-v2/implementation/round-01.md) | [17832a8](https://github.com/RicLumen/witan/commit/17832a872f122843447cd23538a8d51b43bcfc72)（部分） | [R2 未通过 @ff41cc5](consensus-v2/implementation/round-02.md) | deferred | R2 降为 P2：弃权票缺失/非法 scores 仍可通过；后续范围排除。 范围排除依据见[R3 任务书](consensus-v2/implementation/briefs/review-brief-v2-r3.md)。 |
| <a id="cv2-i-r04"></a>CV2-I-R04 / R-04 | M>1 要求 dissent，但 prompt 和输入证据不足以让模型产出合法 dissent / P1 | [实现 R1](consensus-v2/implementation/round-01.md) | [17832a8](https://github.com/RicLumen/witan/commit/17832a872f122843447cd23538a8d51b43bcfc72)；[7f06d0f](https://github.com/RicLumen/witan/commit/7f06d0ff227e986b0590448ddf043b98a751a448)；[4f0c3ff](https://github.com/RicLumen/witan/commit/4f0c3ff7470866b38dbe3909b5c60144ea1ec493) | [R4 通过 @27a64e6 / 修复 4f0c3ff](consensus-v2/implementation/round-04.md) | verified | 仅 R4 指定问题及直接回归；不扩展到其他 R-xx 或真实模型 E2E。 |
| <a id="cv2-i-r05"></a>CV2-I-R05 / R-05 | dissent 只校验覆盖和字符串类型，没有验证引用；M=1 的 host 合成也不满足证据要求 / P1 | [实现 R1](consensus-v2/implementation/round-01.md) | [17832a8](https://github.com/RicLumen/witan/commit/17832a872f122843447cd23538a8d51b43bcfc72)（部分） | [R2 未通过 @ff41cc5](consensus-v2/implementation/round-02.md) | deferred | 引用作者/回退条件与 M=1 模板异议仍有缺口。 范围排除依据见[R3 任务书](consensus-v2/implementation/briefs/review-brief-v2-r3.md)。 |
| <a id="cv2-i-r06"></a>CV2-I-R06 / R-06 | required_dissent_ids 使用最大票数而非最终胜者票数，并混用合并前后的评分口径 / P1 | [实现 R1](consensus-v2/implementation/round-01.md) | [17832a8](https://github.com/RicLumen/witan/commit/17832a872f122843447cd23538a8d51b43bcfc72)；[7f06d0f](https://github.com/RicLumen/witan/commit/7f06d0ff227e986b0590448ddf043b98a751a448) | [R3 通过 @7f06d0f](consensus-v2/implementation/round-03.md) | verified | R4 未重审本项，保留 R3 的局部复核范围。 |
| <a id="cv2-i-r07"></a>CV2-I-R07 / R-07 | 推翻初投超级多数与裁决理由的硬条件只写在 prompt 中 / P1 | [实现 R1](consensus-v2/implementation/round-01.md) | [17832a8](https://github.com/RicLumen/witan/commit/17832a872f122843447cd23538a8d51b43bcfc72)（部分） | [R2 未通过 @ff41cc5](consensus-v2/implementation/round-02.md) | deferred | 推翻超级多数的新增 blocker 未充分绑定被推翻方向。 范围排除依据见[R3 任务书](consensus-v2/implementation/briefs/review-brief-v2-r3.md)。 |
| <a id="cv2-i-r08"></a>CV2-I-R08 / R-08 | Phase 4 的风险处理字段与 prompt 不一致，合法修复无法关闭 blocker / P1 | [实现 R1](consensus-v2/implementation/round-01.md) | [17832a8](https://github.com/RicLumen/witan/commit/17832a872f122843447cd23538a8d51b43bcfc72)；[7f06d0f](https://github.com/RicLumen/witan/commit/7f06d0ff227e986b0590448ddf043b98a751a448)；[4f0c3ff](https://github.com/RicLumen/witan/commit/4f0c3ff7470866b38dbe3909b5c60144ea1ec493) | [R4 通过 @27a64e6 / 修复 4f0c3ff](consensus-v2/implementation/round-04.md) | verified | 仅 R4 指定问题及直接回归；不扩展到其他 R-xx 或真实模型 E2E。 |
| <a id="cv2-i-r09"></a>CV2-I-R09 / R-09 | Phase 4 修正复核丢弃新增风险，并可关闭批评者明确列为未解决的 blocker / P1 | [实现 R1](consensus-v2/implementation/round-01.md) | [17832a8](https://github.com/RicLumen/witan/commit/17832a872f122843447cd23538a8d51b43bcfc72) | [R2 通过 @ff41cc5](consensus-v2/implementation/round-02.md) | verified | R3/R4 未重审本项；当前全量回归不是新的逐路径独立复核。 |
| <a id="cv2-i-r10"></a>CV2-I-R10 / R-10 | 批评者调用失败时仍能把 peer review 当作成功 / P1 | [实现 R1](consensus-v2/implementation/round-01.md) | [17832a8](https://github.com/RicLumen/witan/commit/17832a872f122843447cd23538a8d51b43bcfc72)；[7f06d0f](https://github.com/RicLumen/witan/commit/7f06d0ff227e986b0590448ddf043b98a751a448)；[4f0c3ff](https://github.com/RicLumen/witan/commit/4f0c3ff7470866b38dbe3909b5c60144ea1ec493) | [R4 通过 @27a64e6 / 修复 4f0c3ff](consensus-v2/implementation/round-04.md) | verified | 仅 R4 指定问题及直接回归；不扩展到其他 R-xx 或真实模型 E2E。 |
| <a id="cv2-i-r11"></a>CV2-I-R11 / R-11 | 统一风险台账缺少出局方向处置及 accepted/rejected 权限流程，方向级 blocker 会污染整场 / P1 | [实现 R1](consensus-v2/implementation/round-01.md) | [17832a8](https://github.com/RicLumen/witan/commit/17832a872f122843447cd23538a8d51b43bcfc72)；[7f06d0f](https://github.com/RicLumen/witan/commit/7f06d0ff227e986b0590448ddf043b98a751a448)；[4f0c3ff](https://github.com/RicLumen/witan/commit/4f0c3ff7470866b38dbe3909b5c60144ea1ec493) | [R4 通过 @27a64e6 / 修复 4f0c3ff](consensus-v2/implementation/round-04.md) | verified | 仅 R4 指定问题及直接回归；不扩展到其他 R-xx 或真实模型 E2E。 |
| <a id="cv2-i-r12"></a>CV2-I-R12 / R-12 | Phase 6 的独立性判断与修订角色未正确使用方向作者集合 / P1 | [实现 R1](consensus-v2/implementation/round-01.md) | [17832a8](https://github.com/RicLumen/witan/commit/17832a872f122843447cd23538a8d51b43bcfc72) | [R2 通过 @ff41cc5](consensus-v2/implementation/round-02.md) | verified | R3/R4 未重审本项；当前全量回归不是新的逐路径独立复核。 |
| <a id="cv2-i-r13"></a>CV2-I-R13 / R-13 | 逻辑调用上限没有覆盖平票扩容和 Phase 6 修订的合法路径 / P1 | [实现 R1](consensus-v2/implementation/round-01.md) | [17832a8](https://github.com/RicLumen/witan/commit/17832a872f122843447cd23538a8d51b43bcfc72)；[7f06d0f](https://github.com/RicLumen/witan/commit/7f06d0ff227e986b0590448ddf043b98a751a448) | [R3 通过 @7f06d0f](consensus-v2/implementation/round-03.md) | verified | R4 未重审本项，保留 R3 的局部复核范围。 |
| <a id="cv2-i-r14"></a>CV2-I-R14 / R-14 | 确认材料与哈希没有完整绑定最终行动包、约束和风险处理 / P1 | [实现 R1](consensus-v2/implementation/round-01.md) | [17832a8](https://github.com/RicLumen/witan/commit/17832a872f122843447cd23538a8d51b43bcfc72)（部分） | [R2 未通过 @ff41cc5](consensus-v2/implementation/round-02.md) | deferred | 确认材料与完整哈希载荷未完整绑定。 范围排除依据见[R3 任务书](consensus-v2/implementation/briefs/review-brief-v2-r3.md)。 |
| <a id="cv2-i-r15"></a>CV2-I-R15 / R-15 | 确认中新增 major/minor 会修改当前哈希载荷，却不产生新版本或重确认 / P1 | [实现 R1](consensus-v2/implementation/round-01.md) | [17832a8](https://github.com/RicLumen/witan/commit/17832a872f122843447cd23538a8d51b43bcfc72) | [R2 通过 @ff41cc5](consensus-v2/implementation/round-02.md) | verified | R3/R4 未重审本项；当前全量回归不是新的逐路径独立复核。 |
| <a id="cv2-i-r16"></a>CV2-I-R16 / R-16 | 灰区裁决看到的是静默截断正文，缺少判等必需的结构与风险字段 / P1 | [实现 R1](consensus-v2/implementation/round-01.md) | [17832a8](https://github.com/RicLumen/witan/commit/17832a872f122843447cd23538a8d51b43bcfc72)（部分） | [R2 未通过 @ff41cc5](consensus-v2/implementation/round-02.md) | deferred | 灰区 same/diff_fields、embedding 长度/strict 失败仍有限制；默认 null 不等于真实适配器已验证。 范围排除依据见[R3 任务书](consensus-v2/implementation/briefs/review-brief-v2-r3.md)。 |
| <a id="cv2-i-r17"></a>CV2-I-R17 / R-17 | 补位直接创建新方向，跳过 embedding、判等和完整簇检查 / P1 | [实现 R1](consensus-v2/implementation/round-01.md) | [17832a8](https://github.com/RicLumen/witan/commit/17832a872f122843447cd23538a8d51b43bcfc72)；[7f06d0f](https://github.com/RicLumen/witan/commit/7f06d0ff227e986b0590448ddf043b98a751a448) | [R3 通过 @7f06d0f](consensus-v2/implementation/round-03.md) | verified | R4 未重审本项，保留 R3 的局部复核范围。 |
| <a id="cv2-i-r18"></a>CV2-I-R18 / R-18 | 终态没有验证行动非空和字段合法，空行动包可被授予 completed / P1 | [实现 R1](consensus-v2/implementation/round-01.md) | [17832a8](https://github.com/RicLumen/witan/commit/17832a872f122843447cd23538a8d51b43bcfc72) | [R2 通过 @ff41cc5](consensus-v2/implementation/round-02.md) | verified | R3/R4 未重审本项；当前全量回归不是新的逐路径独立复核。 |
| <a id="cv2-i-r19"></a>CV2-I-R19 / R-19 | 审计不能重放计票、合并、确认或风险状态，终态统计无法核验 / P1 | [实现 R1](consensus-v2/implementation/round-01.md) | [17832a8](https://github.com/RicLumen/witan/commit/17832a872f122843447cd23538a8d51b43bcfc72)（部分） | [R2 未通过 @ff41cc5](consensus-v2/implementation/round-02.md) | deferred | L2：事件数据可变、重放材料与迟到审计不完整。 范围排除依据见[R3 任务书](consensus-v2/implementation/briefs/review-brief-v2-r3.md)。 |
| <a id="cv2-i-r20"></a>CV2-I-R20 / R-20 | MCP 丢弃原生 v2 结果，消费者无法获得协议版本、共识等级或已确认包身份 / P1 | [实现 R1](consensus-v2/implementation/round-01.md) | [2a46af4](https://github.com/RicLumen/witan/commit/2a46af42385308783818ed5e90266b81f9c738bc) | [R2 通过 @ff41cc5](consensus-v2/implementation/round-02.md) | verified | R3/R4 未重审本项；当前全量回归不是新的逐路径独立复核。 |
| <a id="cv2-i-r21"></a>CV2-I-R21 / R-21 | A=0 或缺少独立支持时仍调用授权，并将有效否决结果误归为 blocked / P1 | [实现 R1](consensus-v2/implementation/round-01.md) | [17832a8](https://github.com/RicLumen/witan/commit/17832a872f122843447cd23538a8d51b43bcfc72) | [R2 通过 @ff41cc5](consensus-v2/implementation/round-02.md) | verified | R3/R4 未重审本项；当前全量回归不是新的逐路径独立复核。 |
| <a id="cv2-i-r22"></a>CV2-I-R22 / R-22 | 批评者排序把“未评价”当成最低分，错误优先选择未评分者 / P1 | [实现 R1](consensus-v2/implementation/round-01.md) | [17832a8](https://github.com/RicLumen/witan/commit/17832a872f122843447cd23538a8d51b43bcfc72)；[7f06d0f](https://github.com/RicLumen/witan/commit/7f06d0ff227e986b0590448ddf043b98a751a448) | [R3 通过 @7f06d0f](consensus-v2/implementation/round-03.md) | verified | R4 未重审本项，保留 R3 的局部复核范围。 原 P1 在 R2 按残余路径记为 P2。 |
| <a id="cv2-i-r23"></a>CV2-I-R23 / R-23 | 配置校验未覆盖默认值组合和若干运行时类型 / P2 | [实现 R1](consensus-v2/implementation/round-01.md) | [17832a8](https://github.com/RicLumen/witan/commit/17832a872f122843447cd23538a8d51b43bcfc72) | [R2 通过 @ff41cc5](consensus-v2/implementation/round-02.md) | verified | R3/R4 未重审本项；当前全量回归不是新的逐路径独立复核。 |
| <a id="cv2-i-r24"></a>CV2-I-R24 / R-24 | v2 MCP 调用绕过已有共享配额账本 / P2 | [实现 R1](consensus-v2/implementation/round-01.md) | [17832a8](https://github.com/RicLumen/witan/commit/17832a872f122843447cd23538a8d51b43bcfc72)（部分）；[42d8cec](https://github.com/RicLumen/witan/commit/42d8cec6c3b486f76e90bc364b9814b3c0620850)（共享调度/Provider） | [R2 未通过 @ff41cc5](consensus-v2/implementation/round-02.md) | needs-verification | R2 的实际重试漏账后由共享 42d8cec 修复部分底层机制；现有 v2 R-24 测试未覆盖多 job 实际重试的完整复现，需针对性重验。 范围排除依据见[R3 任务书](consensus-v2/implementation/briefs/review-brief-v2-r3.md)。 |
| <a id="cv2-i-r25"></a>CV2-I-R25 / R-25 | result-v2 在 TypeScript 中并非判别式类型 / P2 | [实现 R1](consensus-v2/implementation/round-01.md) | [17832a8](https://github.com/RicLumen/witan/commit/17832a872f122843447cd23538a8d51b43bcfc72) | [R2 通过 @ff41cc5](consensus-v2/implementation/round-02.md) | verified | R3/R4 未重审本项；当前全量回归不是新的逐路径独立复核。 |

## 设计第二轮的归属与当前工程事项

设计第二轮原文从提交 4e93e4a 的 REVIEW-CONSENSUS-V2-R2.md 原样恢复为 [design/round-02.md](consensus-v2/design/round-02.md)。该旧文件名后来被实现复核覆盖，不能因此混淆两份报告。R2-01..R2-09 按报告“性质”字段映射旧问题的残余契约，R2-10 的零赞成票边界单独新增；其相邻独立支持条件仍回挂原 P1-09。设计复核检查的是 79d045c 后、4e93e4a 修订前的快照，不把保存报告的 commit 当作报告已验收该 commit。

| 设计第二轮原编号 | 对应台账 ID（按报告性质归属） |
| --- | --- |
| R2-01 | CV2-D-R02、CV2-D-R10 |
| R2-02 | CV2-D-R01、CV2-D-R08 |
| R2-03 | CV2-D-R01、CV2-D-R07 |
| R2-04 | CV2-D-R06、CV2-D-R07 |
| R2-05 | CV2-D-R03、CV2-D-R04 |
| R2-06 | CV2-D-R04、CV2-D-R05 |
| R2-07 | CV2-D-R08、CV2-D-R09 |
| R2-08 | CV2-D-R10 |
| R2-09 | CV2-D-R11、CV2-D-R13 |
| R2-10 | CV2-D-R17（新 A=0 边界）；独立支持残余关联 CV2-D-R09 |

以下是当前工程事项，和历史 Review 的 71 条分开统计：

| 事项 | 证据与处理范围 |
| --- | --- |
| 干净环境 npm ci 失败 | 锁文件可选平台条目缺失，见[验证记录](../../validation/README.md)；P3/独立修复，P2 不改依赖。 |
| 版本显示不一致 | v0.3.1 Tag 已存在，package/CLI/MCP 仍是 0.1.0；P3 同步，历史 Tag 保留。 |
| MCP 客户端脚本的机器路径 | [脚本](../../scripts/test-mcp-client.mjs)仍含旧环境路径；P3 或独立脚本整治。 |
| 直接 CLI v2 共享调度器 | 已关闭。原「未注入 scheduler」由 PR #13（引擎默认 QuotaScheduler）与 PR #15（CLI 与 MCP 共用持久账本）修复。见 [CLI-V2-SCHEDULER](../development/known-issues.md) 与[配置指南](../guides/configuration.md)。 |
| 真实 E2E 与默认 embedding | 历史 E2E 为 partial；embedding 默认 null，未接真实模型。 |
| 统一 API `pool_state: verified` | 已关闭为加载拒绝（UAA-L08）。证据绑定仍未落地，所以没有「已证实」。UAA-L11 已满足（magpie 走 connection，不是生产批准）。spec 仍是 draft：UAA-L16 未满足。UAA-L17 已满足（方向 C 映射表，不是生产批准，未知没有写成满足）。UAA-L18 已满足（连接字段与 restricted_read 拆分，不是生产批准，也不是证据绑定）。见 [生产就绪验收](../protocols/unified-api-access.md#uaa-lock-criteria)。2026-11-02 的原生登录草案见 [native-official-login](../protocols/native-official-login.md)（draft。Codex Responses 已有实现，Gemini generateContent 尚未实现，不改锁定行，不是生产批准）。不改变上面 71 条的计数。 |

返回[评审索引](README.md)或[文档导航](../README.md)。
