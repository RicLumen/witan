---
description: 发起一场 witan 多模型合议（convene a multi-model deliberation）
---

# /deliberate — 发起会议

把一个难问题交给 witan，让多个模型合议、给出共识和行动项。你是会议召集人：**只有你觉得值得，才开这个会**（多模型成本随模型数接近平方增长，不要滥用）。

## 参数

```
/deliberate [--effort quick|standard|deep] [--protocol v1|v2] <问题>
```

- `$ARGUMENTS` 里解析：可选 `--effort`（默认 `standard`；`quick`=1 轮便宜，`deep`=3 轮最贵）、`--protocol`（默认 `v2`，六阶段共识协议；`v1` 为老版辩论流程）。
- 剩下全部文字即为合议问题。如果 `$ARGUMENTS` 为空或只有 flag、没有问题，**先问用户**要合议什么，不要自己编一个问题去跑。

这里的默认 v2 是 Host 命令的选择；直接使用 CLI 或 MCP 时，未指定 `protocol` 仍默认 v1。协议规范和实现入口见[文档导航](../docs/README.md)。

## 执行

1. 运行（这一步可能耗时几分钟，**不要提前超时放弃**，必要时在后台跑）：

```bash
witan deliberate --protocol <v2|v1> --output /tmp/witan-<时间戳>.json "<问题>"
```

`--effort` 映射：`quick` 加 `--rounds 1`，`standard` 不加（用配置默认 2 轮），`deep` 加 `--rounds 3`。
如需留档，加 `--report /tmp/witan-<时间戳>.md`。注意：`--output` 不是可选的——人话输出与 Markdown 报告暂不含缺口字段，缺口判定必须读 `--output` 的完整 JSON；每局用不同的时间戳文件，原局结果不要覆盖。

2. witan CLI 会直接输出合议报告。拿到结果后，用**人话**向用户汇报，不要贴原始 JSON：
   - 结论状态：`completed`（达成共识）/ `blocked` / `deadlock`（未达成）
   - 共识等级：`unanimous` / `supermajority` / `plurality_decider` / 无
   - 行动项：逐条列出（内容 + 负责人）
   - 关键异议：如果有 dissent，用一两句话说明反对意见是什么、最终如何处置的
   - 如果是 `blocked`/`deadlock`，说明卡在哪一阶段、为什么

3. 缺料闭环：读 `--output` 的 JSON，检查 `informationGaps` / `gapsBlockConclusion`。如果 flag 为 true，结论因缺料不可信——**不要直接执行**（v1 还会表现为 `partial` 且行动项为空；v2 的 status 与行动项不变，但 flag 本身就是信号）。向用户说明缺了什么：请用户补料，或你按清单取材（项目内检索、查文档、把缺口的 question 转问用户）。然后用补料后的简报重新跑一局：原问题 + 补料内容 + 前次缺口清单附注（同样用新的 `--output` 文件）；新局的缺口为空即闭环。原局的 JSON 留档，不用删。详见[信息缺口指南](../docs/guides/information-gaps.md)。

## 注意事项

- 这是**手动触发**：不要在任何自动流程里调用本命令。只有用户打出 `/deliberate` 才开会。
- 问题越具体、约束给得越清楚，合议质量越高。如果用户的问题含糊，先追问一句再开跑，比跑完返工便宜。
