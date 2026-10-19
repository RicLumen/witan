# 历史评审与任务书索引

本目录按评审对象和阶段归档原始材料。下表记录的是**各报告当时的范围、基线和结论**；原报告结论不改写，本轮按留存的针对性证据和实际执行的回归建立台账。测试通过、某轮指定问题通过，都不表示所有历史问题已经关闭。

逐问题的 scope 唯一 ID、修复提交、针对性复核与遗留状态见[状态台账](status.md)，状态规则见[评审流程](../development/review-process.md)。本轮还从 Git 历史恢复了被同名文件覆盖的设计第二轮报告，原文逐字保留。

## 评审报告与原路径映射

表中原路径均相对仓库根；目标链接相对本索引。

| 原路径 | 归档报告 | 报告自述基线与范围 | 当时结论或证据边界 |
| --- | --- | --- | --- |
| `REVIEW.md` | [slice-01/round-01.md](slice-01/round-01.md) | Slice 1 内核，2026-10-18；未注明 commit | 20 项问题：11 P1、9 P2；未运行完整 Vitest/构建流程 |
| `REVIEW-MCP.md` | [slice-02/round-01.md](slice-02/round-01.md) | Slice 2 MCP，`6d0e0d1` | 7 项问题：3 P1、4 P2；正常调用路径打通，长期运行能力尚未验收 |
| `REVIEW-SLICE12-R2.md` | [slice-01-02/round-02.md](slice-01-02/round-02.md) | Slice 1/2 复核，`5d0d7dd` | 首轮 27 项中 17 通过、10 未完全关闭，另发现 1 P1、1 P2 |
| `REVIEW-CONSENSUS-V2.md` | [consensus-v2/design/round-01.md](consensus-v2/design/round-01.md) | **设计评审**，2026-10-18；原稿快照 SHA-256 见正文 | 建议修复 P1 后再实现；可见设计稿截断，存在证据范围限制 |
| `REVIEW-CONSENSUS-V2-R2.md`（设计版本，取自 `4e93e4a`） | [consensus-v2/design/round-02.md](consensus-v2/design/round-02.md) | **设计复核**，检查 79d045c 后、4e93e4a 再修订前的 276 行快照；哈希见正文 | 16 项中 4 通过、12 部分通过，提出 R2-01..R2-10；与同名的实现报告分别保存 |
| `REVIEW-CONSENSUS-V2-IMPL.md` | [consensus-v2/implementation/round-01.md](consensus-v2/implementation/round-01.md) | **实现评审**，`de6433d` | 测试通过但发现协议缺口；不能以通过数量代替问题验收 |
| `REVIEW-CONSENSUS-V2-R2.md` | [consensus-v2/implementation/round-02.md](consensus-v2/implementation/round-02.md) | 实现复核，`ff41cc5` | 9 项通过、16 项未通过，暂不可合并 |
| `REVIEW-CONSENSUS-V2-R3.md` | [consensus-v2/implementation/round-03.md](consensus-v2/implementation/round-03.md) | 指定 8 项复核，`7f06d0ff227e986b0590448ddf043b98a751a448` | 4 项通过、4 项未通过；不包含排除在范围外的架构级/P2 问题 |
| `REVIEW-CONSENSUS-V2-R4.md` | [consensus-v2/implementation/round-04.md](consensus-v2/implementation/round-04.md) | 修复提交 `4f0c3ff7470866b38dbe3909b5c60144ea1ec493`；报告 HEAD `27a64e6a9e6d288d48c8876bdd4f30dc2a98ea46` | 仅 R-04/R-08/R-10/R-11 四项通过，不能据此宣布所有历史问题关闭 |

设计评审与实现复核分目录保存。设计第二轮来自 [4e93e4a 中的原始文件](https://github.com/RicLumen/witan/blob/4e93e4a/REVIEW-CONSENSUS-V2-R2.md)，本次仅恢复该 blob；同一旧文件名后来用于实现第二轮，不能按文件名自动归属 scope。现行规范头部已区分设计修订、实现状态与已知限制。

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
- 原问题编号保留；台账唯一 ID 使用 `S1-R01`、`S2-R01`、`CV2-D-R01`、`CV2-I-R01` 等命名空间，引用复核证据时再注明阶段和轮次。`round-02` 等名称表示该 scope 的评审轮次，不表示协议版本或产品版本。
- 逐问题的修复 commit、复核状态和已知限制见[台账](status.md)。本索引只转述历史报告的范围与结论；后续长期限制入口见 [ROADMAP](../../ROADMAP.md)。
- 最终任务书可归档，临时草稿不入库，按[贡献规范](../../CONTRIBUTING.md)与[评审流程](../development/review-process.md)执行；历史任务书只保存当时输入，不充当当前操作指令。

## 仓库治理复核

- [P2 首轮复核](repository-governance/p2/round-01.md)：目标提交 `560ea3a`；未发现 P1，发现 1 项 P2（`GOV-P2-R01`，开发 Node.js 版本前置条件）。[修复后核对](repository-governance/p2/round-02.md)已验证该文档问题关闭，修复提交为 `ee4d7c8`。该命名空间与历史协议问题台账分开。
- [P3-R2 smoke 补修自检](repository-governance/p3/round-02.md)：修复提交 `ba5cf3d`，对应 `GOV-P3-R1-01` / `GOV-P3-R1-02`；新增反例在旧主脚本上失败，补修后本地回归通过。两项单独记为 fixed-unverified，等待独立 Review 与新 PR 的真实 CI；不改变历史 71 项状态。[原始输入任务书](repository-governance/p3/briefs/WITAN_P3_R2_SMOKE_FIX_BRIEF.md)按原文保存，不作为后续操作指令。

返回[文档导航](../README.md)；当前检查结果见[验证索引](../../validation/README.md)。
