# OpenRouter Cost Router for Codex

用最近的实际 token 用量（并结合 OpenRouter 官网公开的端点缓存命中率统计），在所选 OpenRouter 模型的公开端点之间比较预计请求费用。插件提供启动和诊断指引，请求路由由本地网关执行。Codex 通过网关读取 OpenRouter 的模型目录，可以用 `/model` 点选模型。

## 启动 Codex

需要 Node.js 22.13 或更新版本、Codex CLI，以及已在终端设置的 `OPENROUTER_API_KEY`。项目仅使用 Node.js 内置模块。

在想交给 Codex 的项目目录运行启动器：

```bash
node /home/orangepi/code/openrouter-cost-router/plugins/openrouter-cost-router/cli.mjs codex
```

首次启动默认使用 **DeepSeek V4.1 Flash 1214**（`deepseek/deepseek-v4.1-flash-1214`）。可用 `-m` 指定其他 OpenRouter 模型 ID（例如 `deepseek/deepseek-v4.1-flash-1017`），或启动后用 `/model` 切换。

### 启动前交互选择界面

在交互终端启动 `codex` 时，网关会先拉取当前模型的 OpenRouter 公开端点报价与官网真实缓存命中率统计，并展示启动前选择界面：

- 对比 **不同能力档位**（完整能力 `tools+struct+req_tool` / 工具+结构化 / 宽松按请求校验）下最便宜的端点；
- 同时展示各端点的 **标价（入/出/缓存读 $/M）**、**按本地最近请求 cache 情况（或典型 Codex 基准）的估算花费**、以及 **按官网实测缓存命中率的估算花费**；
- 支持一键调整上下文下限（默认 `272K`）、能力档位、是否允许原厂/超大云 `unknown` 精度、排除审核/临时端点/Flex、估价基准、忽略名单，或直接按编号 `1-8` 锁定单个端点（仅对当前预览模型生效，Codex 内 `/model` 切其他模型自动恢复动态路由），回车即可启动 Codex。
- 同时展示**本机近 30 天实测端点表现**（请求数、均值输入/输出、实测缓存命中率），也可单独运行 `stats` 查看长期表现：

```bash
node /home/orangepi/code/openrouter-cost-router/plugins/openrouter-cost-router/cli.mjs stats
```

如不需要交互界面，可传 `--no-ui` 或设置 `OPENROUTER_ROUTER_NO_UI=1`；也可以单独运行 `preview` 仅查看报价与对比表：

```bash
node /home/orangepi/code/openrouter-cost-router/plugins/openrouter-cost-router/cli.mjs preview deepseek/deepseek-v4.1-flash-1214
```

```bash
OPENROUTER_ROUTER_MAX_CACHE_READ=0.003 \
OPENROUTER_ROUTER_IGNORE=wafer,sail-research \
node /home/orangepi/code/openrouter-cost-router/plugins/openrouter-cost-router/cli.mjs codex --no-ui -m deepseek/deepseek-v4.1-flash-1214
```

## 路由规则

- **费用估算与缓存命中率**：读取所选模型的端点报价，结合最近七天经过此网关的该模型平均输入/输出长度（默认最近 40 条；无样本时按 100K 输入 / 1K 输出稳态基准）。在默认 `OPENROUTER_ROUTER_CACHE_MODE=auto` 下，所有候选端点统一按 OpenRouter 官网实测缓存命中率（缺失或官网统计不可用时统一按默认 95% 稳态命中率）计算单次预期费用，避免单次冷启动首轮拉低某端点评分。
- **排序优先级**：预计单次请求费用（核心）→ 缓存读取单价 → 1 天可用率（`uptime_last_1d`，高优先）→ 吞吐量 P50（最低优先级兜底，不按首字延迟过滤）→ 端点名。
- **会话粘性与重选**：同一会话在 60 分钟活跃窗口内优先沿用上次端点（保留热缓存，包含隐式缓存首轮预热），切去其他端点按冷缓存重建估价（仅当原端点涨价离谱、重建后新端点仍更便宜时才切）；会话超过 60 分钟过期后与新会话一致，所有端点重新按稳态缓存成本公平比价。
- **高精度白名单（不损失性能）**：默认只允许显式标为 `FP8`、`MXFP8`、`FP16`、`BF16`、`FP32` 的端点（排除 `FP4`、`MXFP4`、`NVFP4`、`INT4`、`FP6`、`INT8`），同时仅对**超大云厂商与模型原厂**（`google-vertex`、`google-ai-studio`、`amazon-bedrock`、`azure`、`cloudflare`、`alibaba`、`baidu`、`nvidia`、`deepseek`、`openai`、`anthropic`、`meta`、`mistral`、`cohere`、`x-ai`、`xiaomi`、`tencent`、`z-ai`、`minimax`、`moonshotai`、`upstage`）放宽 `unknown` 精度标签（第三方算力商必须显式声明 `FP8+`）。可用 `OPENROUTER_ROUTER_TRUSTED_UNKNOWN` 自定义或 `OPENROUTER_ROUTER_ALLOW_TRUSTED_UNKNOWN=0` 关闭。
- **冷启动一致性**：本机无历史样本时，CLI 按长程 Coding 稳态参考（100K 输入 / 1K 输出 + 官网命中率或默认 95% 缓存）估算费用，确保冷启动首轮选中的节点与启动界面 Top 1 一致。
- **上下文与能力门槛**：默认要求 `context_length >= 272_000`（`OPENROUTER_ROUTER_MIN_CONTEXT` 可调），最大输出不做额外限制（仅校验满足本次请求的 `max_output_tokens`）。CLI 默认启用完整能力模式（`OPENROUTER_ROUTER_CAPABILITIES=full`，要求 `tools` + `structured_outputs` + `tool_choice.required`），也可切换为 `standard` 或 `request`（仅按本次请求所需参数校验）。
- **分时价格与 Flex 自动冷却**：实时按当前时间套用 `pricing.overrides`（报价缓存 60 秒）；Flex 端点默认允许参与比价，若运行中观测到某 Flex 端点被上游静默回退到标准档计费，网关自动进入 **15 分钟冷却**，期间按其标准档价格参与比价（也可通过 `OPENROUTER_ROUTER_EXCLUDE_FLEX=1` 或界面 `[f]` 彻底排除）。
- **审核与临时端点**：当加载到官网统计时，CLI 默认排除 `moderation_required`（强制审核）与 `is_provisional`（临时/试用）端点，均可在启动前界面或环境变量中关闭。
- **回退策略**：CLI 默认将 `OPENROUTER_ROUTER_FALLBACK_RATIO` 设为 `1.1`，在 OpenRouter 报告 429 限流或 404 无可用端点时，自动尝试预计贵不超过 10% 的次优端点。

默认数据库位于 `~/.local/state/openrouter-cost-router/usage.sqlite`，也可用 `OPENROUTER_ROUTER_DB` 指定其他路径。`OPENROUTER_ROUTER_WINDOW` 可调整样本数。

## 独立运行网关

供已经运行的 Codex 客户端或桌面应用连接：

```bash
node /home/orangepi/code/openrouter-cost-router/plugins/openrouter-cost-router/cli.mjs serve 17863
```

在 Codex 用户配置顶层设置 `model_provider` 和 `model`，并加入供应商表：

```toml
model = "deepseek/deepseek-v4.1-flash-1214"
model_provider = "openrouter-cost-router"

[model_providers.openrouter-cost-router]
name = "OpenRouter Cost Router"
base_url = "http://127.0.0.1:17863/v1"
model_catalog_url = "http://127.0.0.1:17863/v1/models"
wire_api = "responses"
env_key = "OPENROUTER_API_KEY"
supports_websockets = false
```

网关打印实际地址。用 `/status` 查看最低的几个费用估算、实际请求的端点和记录到的 token 用量：

```bash
curl -fsS 'http://127.0.0.1:17863/status' \
  -H "Authorization: Bearer $OPENROUTER_API_KEY"
```

## 安装 Codex 操作技能

```bash
codex plugin marketplace add /home/orangepi/code/openrouter-cost-router
codex plugin add openrouter-cost-router@local-openrouter
```

安装后可调用 `$openrouter-cost-router` 获取启动和诊断指引。

## 测试

```bash
cd /home/orangepi/code/openrouter-cost-router
node --test
```

测试使用模拟 OpenRouter 的端点报价、官网统计和流式响应。本机允许绑定回环端口时，可用 `OPENROUTER_TEST_LOOPBACK=1 node --test` 验证 HTTP 转发。
