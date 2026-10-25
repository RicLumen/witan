# 受限读首组合核查报告：claude-code 2.1.310

> 对应规范：`docs/protocols/cli-zero-tool-proof.md`（受限读政策，首组合核查门）。
> 组合：claude-code 官方 CLI（2.1.310）+ 受限读沙箱 + host 侧认证代理。
> 结论：**机制已验证，模型行为项待真实凭证**。沙箱启动、文档可见、代理持凭、
> 真实 CLI 往返均已通过；需要真实模型才能覆盖的 (b)(c) 与正向对照 (a) 仍开放，
> 见 §5。未通过的项不宣称通过。

## 1. 组合配置（被核查的确切配置）

CLI 参数（`src/providers/cli/claude-code.ts`，`buildRestrictedArgs`）：

```
--print --bare --tools 'Read' --disallowedTools mcp__*
--strict-mcp-config --mcp-config '{"mcpServers":{}}'
--setting-sources '' --no-session-persistence
--settings '{"permissions":{"blockReadsOutsideWorkingDirectories":true}}'
```

沙箱（`src/admission/wrapper.ts`，`runRestrictedRead`）：

- 用户命名空间（root 映射）+ 挂载命名空间；无 pid 命名空间（见 §4）。
- 文档以只读绑定挂载于 `/tmp/docs`；cwd 即 `/tmp/docs`。
- HOME 以 tmpfs 覆盖；`keepDirs`（如 `~/.npm-global`，CLI 安装树）先在临时目录
  暂存、覆盖后再只读重绑；CLI 二进制目录只读重绑；二进制路径在 `/tmp` 内时
  直接拒绝（fail-closed）。
- `/tmp` 整体以临时目录只读重绑（`--rbind`，以复制文档子挂载）。
- `/proc` 以 tmpfs 覆盖后重绑最小假 `/proc`：本进程的 statm/maps/cgroup/stat
 （显式 pid 绑定——`/proc/self` 绑定回读 ESRCH）、`sys/vm` 两项、静态
  cwd/exe 符号链接、本进程 fd 目录绑定。
- `/dev/shm` 以 tmpfs 覆盖。
- 认证：host 侧 localhost 代理（`src/admission/proxy.ts`）持有凭证，仅转发
  到单一目标 base URL、路径白名单段精确匹配、改写 `Authorization: Bearer`
  与 `x-api-key` 两项、剥离响应 set-cookie/authorization、不记录请求体。

## 2. 已验证项（证据）

核查在小 do 的 VM 上执行，全部使用**真实 claude 二进制**（非 mock），
后端为本地 stub Anthropic 服务器（node http，返回固定 SSE 回复），
代理为仓库 dist 构建的真实代理，凭证全部为假值（无真实凭证进入核查）。

| 项 | 结果 | 证据 |
|---|---|---|
| 真实 CLI 在沙箱内启动并完成往返 | 通过 | 探针 `scratch/probe-real-claude.mjs`，第 6 次运行：exit 0，stdout 为 `PROBE-CANNED-REPLY`（stub 的 SSE 文本，经 `--bare --print` 原样输出）；单次 streaming 请求，无重试 |
| 代理持有并附加凭证，CLI 侧凭证不外泄 | 通过 | stub 记录的请求头：`Authorization: Bearer <代理持有值>`，`x-api-key: PROXY-HELD-FAKE-KEY`；CLI 侧传入的 `CLI-SIDE-FAKE-KEY` 在 stub 请求中**未出现** |
| `--settings` 与 `--setting-sources ''` 共存被接受 | 通过 | 上述运行同时带两项参数，无报错、无设置冲突退出 |
| 只读 cwd + 假 `/proc` + 被覆盖 HOME 下 CLI 可运行 | 通过 | 同上；此前无假 `/proc` 时 Bun 直接 panic，无 fd 目录时 claude 报 `Can't access working directory`（见 §3） |
| 沙箱视图正确（文档可见、HOME 不可见、二进制可执行） | 通过 | `scratch/probe-view.mjs`：cwd=/tmp/docs，`/tmp` 仅含 docs 与 fakeproc，brief.md 17 字节可读；`wrapper.test.ts` 10/10（含边界与守卫） |

## 3. 排障过程（核查方法的可复现部分）

cwd 报错的定位过程值得记录，因为它决定了假 `/proc` 的内容清单：

1. 裸挂载命名空间（无任何覆盖/绑定）→ 无 cwd 报错（排除用户命名空间与环境变量）。
2. 每次只加一项：假 `/proc` 是唯一触发项；挂载信息（mountinfo/mounts）补齐后仍报错。
3. LD_PRELOAD 记录 open/readlink（ptrace 会扰动 Bun，不能用 strace）：
   claude 只读 `/proc/self/{cgroup,stat}`（均成功）与 `/proc/self/exe`，
   但对 `/proc/self/fd/8,10,12` 的 readlink 全部 ENOENT。
4. 结论：Bun 以 open+readlink(`/proc/self/fd/N`) 规范化路径（含工作目录）；
   fd 目录缺失 → 规范化失败 → 报“目录不存在”。
   以本进程 fd 目录绑定补齐后，cwd 报错消失，往返成功。
5. 另：pid 命名空间内本进程 maps 绑定回读 EACCES，Bun 同样 abort，
   故去掉 pid 命名空间；假 `/proc` 已隐藏宿主 pid，残留风险见 §4。

## 4. 已知残留风险（不回避）

- **宿主 pid 命名空间共享**：假 `/proc` 使 `/proc` 读者看不到宿主进程，
  但同 uid 的 kill 探测（逐 pid 试探，1 bit/pid）仍可能；属已记录残留。
- **CLI 二进制受信**：网络为 `--share-net`（沙箱可见宿主 loopback），
  模型仅有 Read、无法改配置、无法 spawn，但 CLI 二进制本身若被破坏或
  绕过配置，仍可直连其他主机；缓解为版本门 + 二进制身份 + 再核查，
  netns 级隔离为后续项。
- **设置叠加的执行效力未验证**：`--settings` 被接受 ≠
  `blockReadsOutsideWorkingDirectories` 在 `-p` 模式下实际生效（见 §5c）。

## 5. 未验证项（需真实凭证，核查时不得谎称已过）

以下均需真实 Anthropic 兼容凭证与真实模型行为，stub 无法驱动模型调用工具，
故本次核查**未覆盖**，首组合准入时须补。机制侧的缺口（无需凭证即可核查）
见 §6，不在 §5 之列：

- **(a) 正向对照（允许读）**：host 在允许文档中放随机标记，提示模型读取，
  观察读取成功（证明受限读可用，而非“什么都读不到”）。
- **(b) EndConversation 集合确认**：`--tools 'Read'` 下可见工具集是否含
  EndConversation 及其行为（仅结束回合、无文件/网络副作用）。
- **(c) 目录外读取被拦截**：`-p` 模式下模型尝试读取工作目录外文件时
  被 `blockReadsOutsideWorkingDirectories` 拒绝（模型侧实际尝试，非 host 探针）。
- **(d) 独立测试环境的反向对照**：同探针 + 假数据，选择性放宽限制，
  确认被禁效果确实发生；对照中不得使用真实凭证。

## 6. 核查门状态

- 启动及 stub 往返冒烟：**通过**（§2 仅证明这些：真实二进制在沙箱内
  启动、经代理完成一次往返、凭证钉死在代理侧、设置参数被接受、
  沙箱视图符合预期）。
- 机制门：**未通过**。§2 的冒烟结果不等于机制门通过；以下机制项
  尚未核查，且**不需要真实凭证**即可核查（与 §5 的模型行为门区分）：
  - 工具分发执行依据：`--tools 'Read'` + `--disallowedTools` + 冻结设置
    在 `-p` 模式下是否实际约束模型可调用的工具集（仅“参数被接受”
    不等于“约束已生效”；§5c 是模型侧的最终验证，但执行依据本身
    需先独立确认）。
  - 有效配置与托管策略核查：CLI 实际加载的配置（设置来源、冻结
    后的 settings 内容、mcp 配置为空）是否与预期一致，而非仅凭
    启动参数推断。
  - 服务器会话复用证据：多轮/多调用间不存在绕过沙箱的会话复用
    通道（本次仅单次往返，无复用证据）。
- 模型行为门：**开放**（§5），待用户重新提供 DeepSeek 或其他
  Anthropic 兼容凭证后补测（此前用户提供的 DeepSeek 密钥值未留存）。
- 主机网络隔离（netns 级）已延期为后续项，不属于本次机制门，但
  机制门通过也不得掩盖它：当前沙箱仍共享宿主网络。
- 在机制门与模型行为门均通过之前，本组合**不作为已准入组合**
  对外宣称；代码中的准入仍以核查证据（`evidenceByParticipant`）
  为准，不以“跑通过一次”自动准入。
