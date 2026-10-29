# 实测调优指南（ROADMAP 第 8 项）

> 状态：切片 1（harness 核心）与切片 2（`witan tune` CLI）已落地；
> 真实模型试点待定（见“试点”一节）。本指南随切片推进补齐。

## 这是什么

用真实运行数据回答：v1 的轮数与思考强度如何影响讨论效果与 token
消耗，并产出**建议**默认参数。只产出建议，不改任何现有默认值；
改默认值需另行走兼容性决策。完整设计见
[实测调优 spec](../protocols/empirical-tuning.md)。

## 怎么跑（CLI）

```sh
# 默认：内置 12 题任务集 + 网格（轮数 1/2/3 × 默认档位），写 ./tuning-report/
witan tune --mock --out ./tuning-report

# 指定任务集与网格：
witan tune --tasks ./tasks.json --grid ./grid.json --out ./tuning-report

# 真实模型：先打印分发次数上界并要求确认（--yes 跳过确认）
witan tune --tasks ./tasks.json --grid ./grid.json --out ./tuning-report
```

- `--tasks`：任务集 JSON（数组），省略则用内置任务集。
- `--grid`：网格 JSON `{maxRounds: [...], efforts: [...]}`，其中
  `efforts` 用 `null` 表示“不填档位”；省略则用轮数 1/2/3 × 默认档位。
- `--mock`：全部参与者走 mock transport，不耗额度、不持状态锁（冒烟用）。
- 真实运行与 `witan deliberate`、MCP 共用状态目录的单写者锁和 `quota.json`。锁被占用时直接退出。日配额把某一格整轮挡死（该轮每个错误都是 Daily quota exhausted）之后，尚未开始的任务记为 blocked，不再调用模型。结果只是 `partial` 时，下一格仍会启动一次；若这一格也被整轮挡死，其后的任务才不再调用。审议者与决策者不在同一配额组时，决策者配额耗尽不会挡住下一格的审议者调用。SIGINT/SIGTERM 会中止网格、回收 CLI 子进程并释放锁。配置里的 gateway 参与者走与 deliberate 相同的 gateway context。`WITAN_STATE_VOLATILE=1` 不落盘、不持锁，但本次进程内仍共用内存账本。
- `-c/--config`：witan 配置文件路径（默认 `~/.witan/config.yaml`）。
- 输出：`report.md`（人类可读表格 + 观测与建议）与 `report.json`
  （同一数据的机器可读版 + 配置快照 + 每任务原始判定）。

## 试点

真实模型试点（小规模网格 + 内置任务集）用于验证真实路径与报告
口径；完整扫荡的规模（任务数 × 格点数）需负责人按额度定，不由
本指南擅自决定。

## 怎么跑（库级，高级）

```ts
import { runTuningGrid } from './src/tuning/runner.js';
import { TUNING_CORPUS_V1, CORPUS_VERSION } from './src/tuning/corpus.js';
import { renderReportMarkdown } from './src/tuning/report.js';

const report = await runTuningGrid({
  tasks: TUNING_CORPUS_V1,
  grid: { maxRounds: [1, 2, 3], efforts: [undefined, 'medium', 'high'] },
  baseConfig, // WitanConfig：roster、角色、模型固定
  createProvider, // 引擎注入点：mock 用于测试，真实 transport 用于实测
  corpusVersion: CORPUS_VERSION,
});
console.log(renderReportMarkdown(report));
```

`witan tune` 已把上述调用包成命令行：读任务集与网格配置文件，写
`report.md` + `report.json`。未注入 `ledger` 时，每格自建内存账。

## 怎么读报告

- 主指标是 `accuracy`（标准答案命中率）；稳健性信号（核验通过率、
  解析错误率、blocked 率、空行动项率）是辅助，不替代 accuracy。
- 成本看 `callsMade`（硬计数）与 `estimatedTokens`（字符估算，
  chars/4，**不是账单口径**；跨 provider/模型比较时只看相对关系）。
- “观测与建议”段落只陈述数据关系；任何默认值变更都必须另行走
  兼容性决策，报告本身不决定默认值。

## 怎么加任务

任务 JSON 字段：`id`（唯一）、`topic`（发给 v1 的话题）、
`mustContain`（全命中才判对，至少 1 条）、`mustNotContain`
（任一命中即判错）、`notes`（出题意图，不进入 checker）。

checker 是归一化子串匹配（小写折叠 + 删除全部空白），不依赖模型
裁判。写题时注意：

- 答案须有区分度（轮数/档位变化能改变结果），避免全对或全错的
  无效题；
- 多关键字 AND（如“可变”+“默认参数”）比单字答案更抗误判；
- `mustNotContain` 只用于正确结论绝不会陈述的短语，**禁止裸
  token**（邻数、错误选项）：正确结论常在推导中提及邻数或排除
  错误选项，子串否决会把解释更充分的回答静默判错；
- 单字/单数字答案误判风险高，尽量用短语或双关键字。

## 已知局限（不回避）

- token 是字符估算，不是账单口径；provider 真实 usage 回传是独立
  后续工作，报告格式已预留 `usageSource` 字段。
- 任务集之外的结论不外推：报告只给“在该任务集上观测到的”关系。
- 网格只含轮数与档位；roster 规模、v2 参数、提示词本身不在本项。
