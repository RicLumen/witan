---
type: guide
status: draft
owner: RicLumen
last_verified_at: 2026-10-19
applies_to: main d6f552b
---

# 配置、角色与配额

配置路径由[loader](../../src/config/loader.ts)解析：显式 `-c/--config` 必须存在，默认路径为 `~/.witan/config.yaml`。只有缺少默认文件才使用内置起始配置；空、非法或非映射 YAML 会报错。`init` 不覆盖已有用户文件。

配置文件与内置默认值做**顶层浅合并**，不是深层递归补齐；例如自行提供 `roles` 时，应给出完整角色集合。所有配置值中的 `${VAR}` 在运行时展开，未设置的变量展开为空字符串，数组和嵌套对象也会处理。

## API 配置示例

下列模型名和端点均是占位示例，需替换成账户实际支持的值。密钥仅通过环境变量提供，不在仓库提交账户配置或真实密钥。

```yaml
version: 1
participants:
  fast:
    transport: openai-compatible
    base_url: https://api.example.com/v1
    model: YOUR_FAST_MODEL
    api_key: ${WITAN_API_KEY}
    quota_group: shared-account
    quota: { rpm: 10, rpd: 100 }
  deep:
    transport: openai-compatible
    base_url: https://api.example.com/v1
    model: YOUR_DEEP_MODEL
    api_key: ${WITAN_API_KEY}
    quota_group: shared-account
    quota: { rpm: 10, rpd: 100 }
roles:
  deliberators: [fast, deep]
  summarizer: fast
  verifier: deep
  decider: fast
deliberation:
  max_rounds: 2
```

`participants` 的 key 是稳定 participant ID；模型名不是角色名。`deliberators` 不可重复，所有角色必须引用存在的 participant。v1 使用总结者、核验者和决策者；v2 以 deliberators 与 decider 为主要入口，并按阶段选择主张者和批评者。共用 YAML 的 CLI/MCP 仍要求完整角色配置。v2 至少需要满足多参与者 quorum，不能把同账户别名数量当成独立性的实证。

可选 `system_prompt` 是 participant 配置的一部分；v1 把它与 deliberator 提示组合，不能假定 v2 的阶段提示也会注入该字段。支持字段与校验见[配置类型](../../src/config/types.ts)及[loader](../../src/config/loader.ts)。

### 受限读沙箱（仅 claude-code）

```yaml
connections:
  claude-proxy:
    endpoint: http://127.0.0.1:8080       # 宿主侧认证代理，必须是不带路径的 origin
    wire_protocol: anthropic              # 这条连接不用于生成
    route_profile: anthropic-messages-v1
    auth_ref: claude-proxy
    visibility: gateway
    capability: { generation: none, tools: none }
    quota_pool: { pool_state: unknown }
    proxy_env_var: ANTHROPIC_BASE_URL     # 省略时 claude-code 仍用这个名字
auth:
  claude-proxy: { mode: none }            # witan 不向代理附带凭据
participants:
  claude-sandboxed:
    transport: claude-code
    model: claude-opus-5-5
    connection: claude-proxy
    restricted_read:
      home_dir: /home/user                # 默认 $HOME，可省略
      cover_dirs: [/home/user/repo]       # 需遮蔽的其他宿主目录，可省略
      keep_dirs: [/home/user/.npm-global] # 遮蔽后仍需只读恢复的安装子树，可省略
```

旧文件仍可把 `proxy_url` / `proxy_env_var` 写在 `restricted_read` 里。加载时会拆到连接 `proxy-<参与者 id>` 上，目录留在 `restricted_read`。代理地址必须是不带用户信息的 http(s) origin。

配置该字段后，该 participant 的每次调用都在 unshare 沙箱内运行，只读
调用方提供的文档（默认空文档目录，提示词本身经 stdin 传入）。配置不等于
准入：审议使用前仍需通过证据准入（见[受限读证明规范](../protocols/cli-zero-tool-proof.md)）。
`codex-cli` 配这个字段会在加载时直接报错（没有已验证的读约束配方）。
其他非 claude-code transport 会忽略它并打印警告；不要误以为配了就有沙箱保护。

## 轮数与入口差异

- CLI v1：配置 `max_rounds` 默认 2，显式 `--rounds` 覆盖，范围 1..10。
- MCP v1：`effort=quick/standard/deep` 映射 1/2/3 轮，覆盖配置轮数。
- v2：采用 `consensus_v2` 的专用阶段参数，例如 `refine_rounds`、`confirm_revote_max` 和 `budget_cap_tokens`；不要把 v1 的 `--rounds` 或 MCP `effort` 当作 v2 的阶段预算开关。省略 `K_select` 时为 `min(3, n−1)`（3 人默认 2）。默认值和范围见[规范 §9](../protocols/consensus-v2.md)及[运行时校验](../../src/consensus/types.ts)。

`budget_cap_tokens` 当前是启发式预算约束，不是实际服务账单硬上限，见[未关闭限制](../reviews/status.md)。省略时按审议人数缩放（每人 100000 token，至少按 2 人计）。一次运行的最坏上界超过它时，结果会写明要提高 `consensus_v2.budget_cap_tokens`，以及至少要设到的值。这个上界覆盖可见回答，不另行为推理 token 预留；推理在结算时全额计入，可能使后续调用因预算被拒。

参与者或连接可以设 `call_timeout_ms`（正整数毫秒，上限为 Node `setTimeout` 的约 24.8 天）。省略则每次模型调用 10 分钟，与 CLI transport 的默认期限相同。参与者的值优先于连接。到期的调用记为失败尝试，不挂起整场。没有「关掉期限」的配置：没有期限的调用会一直挂起。

## 配额覆盖范围

`quota.rpm/rpd` 是正数配额提示；相同账户别名应设置相同 `quota_group`，已知多个限额按较严格值合并。

`quota` 还可声明订阅池语义（S4）：`billing_type`（`api` 按量 / `subscription` 订阅权益）、`pool_state`（`declared` 已声明 / `unknown` 未知；`verified` 会被加载器拒绝）、`window`（窗口标签，如 `weekly`）、`reset_at`（下次重置，ISO 8601）、`remaining`（观测到的剩余额度，0 有意义、缺失为未知）、`remaining_unit` / `remaining_source`（`manual` 手动登记 / `gateway` 网关报告 / `upstream` 上游报告 / `unknown` 未知）/ `remaining_observed_at`（观测时间）、`max_concurrency`（并发上限，仅声明、不强制）。相同 `quota_group` 的参与者共享一个池，池描述字段必须一致；观测到的剩余额度只带来源与时间展示，未知不写成 0、也不视作无限；预算（T_upper）仍是运行约束，不等于订阅余额。`pool_state: verified` 不能写入配置：证据绑定（来源、连接与路由版本、单次还是固定路由、撤销规则）还没落地，加载器会拒绝它，并在错误里指向 UAA-L08。已经落在 quota.json、断点或 jobs.json 里的 `verified` 读回来是 `declared`，不是归属已核验。见 [生产就绪验收](../protocols/unified-api-access.md#uaa-lock-criteria)。池记录只向前迁移：旧文件可被新程序读取，但旧程序重写 quota 文件会丢失 pools，升级后不要降级使用。池展示是当前声明与历史保留值的合并：某字段若当前配置未声明，显示的是上次运行保留的值，可能早于当前配置，阅读时以当前配置的声明为准。

| 入口 | 当前调度路径 |
| --- | --- |
| 直接 CLI v1 / v2 | 持有与 MCP 相同的状态锁，并把调用记入同一本 `quota.json` 账本 |
| MCP v1/v2 | JobManager 注入这本账本与配额组映射，同一进程内跨 job 共享；重启后当日计数仍在 |
| `witan tune` | 与 deliberate / MCP 同一把锁、同一本账本。`--mock` 不持锁、不记账 |

`WITAN_STATE_VOLATILE=1` 不落盘、不持锁，但本次进程内仍共用内存账本。这是单机单写者账本，不是分布式限额。v2 的 token 估算仍不是账单硬上界。

对于已走调度器的入口，每次实际生成尝试均计次数，失败及重试也计入；预检模型枚举不计生成次数。v1 的 `callsMade` 和 v2 的逻辑调用统计不能假定具有相同口径，v2 token/usage 台账限制见[评审台账](../reviews/status.md)。
