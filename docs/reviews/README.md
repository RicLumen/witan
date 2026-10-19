# 历史评审与任务书索引

本目录按评审对象和阶段归档原始材料。下表记录的是**各报告当时的范围、基线和结论**；本次没有重新验证或改判历史问题。测试通过、某轮指定问题通过，都不表示所有历史问题已经关闭。

## 评审报告与原路径映射

表中原路径均相对仓库根；目标链接相对本索引。

| 原路径 | 归档报告 | 报告自述基线与范围 | 当时结论或证据边界 |
| --- | --- | --- | --- |
| `REVIEW.md` | [slice-01/round-01.md](slice-01/round-01.md) | Slice 1 内核，2026-10-18；未注明 commit | 20 项问题：11 P1、9 P2；未运行完整 Vitest/构建流程 |
| `REVIEW-MCP.md` | [slice-02/round-01.md](slice-02/round-01.md) | Slice 2 MCP，`6d0e0d1` | 7 项问题：3 P1、4 P2；正常调用路径打通，长期运行能力尚未验收 |
| `REVIEW-SLICE12-R2.md` | [slice-01-02/round-02.md](slice-01-02/round-02.md) | Slice 1/2 复核，`5d0d7dd` | 首轮 27 项中 17 通过、10 未完全关闭，另发现 1 P1、1 P2 |
| `REVIEW-CONSENSUS-V2.md` | [consensus-v2/design/round-01.md](consensus-v2/design/round-01.md) | **设计评审**，2026-10-18；原稿快照 SHA-256 见正文 | 建议修复 P1 后再实现；可见设计稿截断，存在证据范围限制 |
| `REVIEW-CONSENSUS-V2-IMPL.md` | [consensus-v2/implementation/round-01.md](consensus-v2/implementation/round-01.md) | **实现评审**，`de6433d` | 测试通过但发现协议缺口；不能以通过数量代替问题验收 |
| `REVIEW-CONSENSUS-V2-R2.md` | [consensus-v2/implementation/round-02.md](consensus-v2/implementation/round-02.md) | 实现复核，`ff41cc5` | 9 项通过、16 项未通过，暂不可合并 |
| `REVIEW-CONSENSUS-V2-R3.md` | [consensus-v2/implementation/round-03.md](consensus-v2/implementation/round-03.md) | 指定 8 项复核，`7f06d0ff227e986b0590448ddf043b98a751a448` | 4 项通过、4 项未通过；不包含排除在范围外的架构级/P2 问题 |
| `REVIEW-CONSENSUS-V2-R4.md` | [consensus-v2/implementation/round-04.md](consensus-v2/implementation/round-04.md) | 修复提交 `4f0c3ff7470866b38dbe3909b5c60144ea1ec493`；报告 HEAD `27a64e6a9e6d288d48c8876bdd4f30dc2a98ea46` | 仅 R-04/R-08/R-10/R-11 四项通过，不能据此宣布所有历史问题关闭 |

设计评审与实现复核分目录保存。旧规范开头“第二轮复核”的叙述不等同于本索引中的实现第二轮结论；原规范元信息的完整核对留待 P2。

## 既有任务书映射

以下 7 份文件原位于 `scratch/`，本轮归档仓库已经跟踪的材料，文件名及正文保持原样。它们是当时的输入，不是当前任务的执行指令。

| 原路径 | 归档任务书 |
| --- | --- |
| `scratch/review-brief-slice12-r2.md` | [Slice 1/2 复核任务书](slice-01-02/briefs/review-brief-slice12-r2.md) |
| `scratch/fix-brief-slice12-r2.md` | [Slice 1/2 修复任务书](slice-01-02/briefs/fix-brief-slice12-r2.md) |
| `scratch/review-brief-v2-impl.md` | [v2 实现首轮任务书](consensus-v2/implementation/briefs/review-brief-v2-impl.md) |
| `scratch/review-brief-v2-r2.md` | [v2 实现第二轮任务书](consensus-v2/implementation/briefs/review-brief-v2-r2.md) |
| `scratch/review-brief-v2-r3.md` | [v2 实现第三轮任务书](consensus-v2/implementation/briefs/review-brief-v2-r3.md) |
| `scratch/review-brief-v2-r4.md` | [v2 实现第四轮任务书](consensus-v2/implementation/briefs/review-brief-v2-r4.md) |
| `scratch/fix-brief-v2-r3.md` | [v2 第三轮修复任务书](consensus-v2/implementation/briefs/fix-brief-v2-r3.md) |

## 历史引用与编号

- 报告和任务书逐字保留，包含原结论、失败记录、机器路径、行号、临时日志位置和旧文件名。历史材料之间引用旧名时，通过上面的映射定位归档文件。
- 原环境的绝对路径及行号链接可能无法在当前机器打开。它们指向当时的源码和证据，不能批量改指当前源码并假定行号仍然对应；应先读取报告基线，再在 Git 历史中定位。未注明基线或未保留的临时输出不能补作已核实证据。
- 原问题编号保留；引用时注明 scope、阶段和轮次，例如 `S1-R01`、`S2-R01`、`CV2-design/round-01/01`、`CV2-implementation/round-01/R-01`。`round-02` 等名称表示该 scope 的评审轮次，不表示协议版本或产品版本。
- 逐问题的修复 commit、复核状态和已知限制追踪表留待 P2 建立。本索引只转述历史报告的范围与结论；后续长期限制入口见 [ROADMAP](../../ROADMAP.md)。
- CONTRIBUTING 中未来任务书入库政策与既有材料的差异留待 P2 修订；本次仅保留和归档已有记录。

返回[文档导航](../README.md)；当前检查结果见[验证索引](../../validation/README.md)。
