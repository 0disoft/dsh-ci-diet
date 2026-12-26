<p align="center"><img src="docs/assets/readme-banner.svg" alt="CI Diet" width="820"></p>

# CI Diet

[English](README.md) · [한국어](README.ko.md) · [简体中文](README.zh-Hans.md) · [हिन्दी](README.hi.md) · [Español](README.es.md) · [Français](README.fr.md)

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-ci-diet"><img src="https://img.shields.io/npm/v/dsh-ci-diet.svg" alt="npm 版本"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="许可证：MIT"></a>
  <a href="https://github.com/0disoft/dsh-ci-diet/actions/workflows/ci.yml"><img src="https://github.com/0disoft/dsh-ci-diet/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
</p>

分析 GitHub Actions 工作流和运行历史，识别不必要的 runner 消耗，并生成可审查的 YAML 补丁。

CI Diet 是 alpha 阶段的 CLI 和 DeepSeek Harness（DSH）插件。它离线扫描工作流定义，并在启用网络访问时通过 `gh` CLI 读取 GitHub Actions 历史。它报告发现并起草小范围的 YAML 修改，不会自动更改工作流。

## 功能

- **静态与历史分析**：离线扫描 `.github/workflows`，可选地通过只读 `gh` API 请求同步运行记录和 job。
- **需审批的 YAML 补丁**：预览字节范围修改（`CD001`、`CD005`、`CD006`、`CD008`），校验摘要与备份，经人工批准后再写入。
- **前后对比测量**：比较选定的工作流运行（`measure`、`compare`），并将观察到的 runner 秒数与模型估算分开展示。
- **PR 与多仓库工作流**：基于 Git 提交差异检查新候选项（`pr-check`），对比多个本地仓库（`portfolio`），生成定期摘要（`digest`），并离线核对 GitHub 用量 CSV（`billing reconcile`）。
- **DSH 集成**：注册 `ci_diet_*` 模型工具以及 **Settings → CI Diet** 和 **CI Diet 审查** 页面。

## 安装

需要 Node `^22.19.0 || >=24.0.0`。DSH 插件需要 DSH `>=0.2.1-rc.2`。

```bash
npm install --global dsh-ci-diet@latest
ci-diet --version
dsh plugin --profile web add dsh-ci-diet@latest
dsh --profile web
```

插件会注册 DSH 工具（`ci_diet_scan`、`ci_diet_sync`、`ci_diet_report`、`ci_diet_prune`、`ci_diet_plan`）以及 **Settings → CI Diet** 和 **CI Diet 审查** 页面。安装包本身不会扫描仓库或修改工作流。未全局安装 CLI 时，可用 `npx dsh-ci-diet@latest` 代替 `ci-diet`。

## 快速开始

在目标仓库中运行。`scan` 离线运行并保存报告；`sync --network` 通过已认证的 `gh` CLI 发起只读 GitHub API 请求获取最近运行和 job。

```bash
ci-diet scan --cwd .
gh auth status
ci-diet sync --cwd . --network
ci-diet report --cwd .
ci-diet report --cwd . --format html --out report.html
```

`gh` 需要 Actions 运行和 job 的读取权限，不需要写入权限。HTML 报告为单个自包含文件，使用内联 CSS，不含脚本和外部请求。在 DSH 中，`ci_diet_scan` 和 `ci_diet_sync` 都会将报告保存到配置的状态目录。

![CI Diet 流程：扫描、预览、人工审批、应用、测量](docs/assets/workflow.svg)

## 补丁流程

变更遵循 **扫描 → 预览 → 批准 → 应用 → 测量**。包括 `ci_diet_plan` 在内的 DSH 模型工具只能预览修改并计算 plan digest，无法批准、应用或回退。批准、应用和回退需在 CLI 或 **CI Diet 审查** 页面中使用 plan digest 末段或 change ID 执行。

```bash
ci-diet plan --cwd . --rule CD006 --workflow .github/workflows/ci.yml --job test --step 1
ci-diet plans --cwd . --plan PLAN_ID
ci-diet approve --cwd . --plan PLAN_ID --confirm CONFIRMATION
ci-diet apply --cwd . --plan PLAN_ID
ci-diet measure --cwd . --change CHANGE_ID --before-runs 100,101 --after-runs 110,111 --network
ci-diet revert --cwd . --change CHANGE_ID
```

每次批准仅授权一个 plan digest。`apply` 会创建备份，仅修改一个现有工作流文件中计划好的字节范围，并校验源文件哈希、依赖哈希、策略、摘要、锁和备份完整性。`revert` 会恢复备份。CI Diet 不会执行 commit、push、deploy、触发工作流、修改 branch protection 或删除 artifact。

## 规则

<p align="center">
  <img src="docs/assets/settings-preview.png" alt="DSH 中的 CI Diet 设置页面" width="820">
</p>
<p align="center"><sub>DSH 中的 Settings → CI Diet。</sub></p>

| 规则 | 默认 | 目标 | 输出 |
| --- | --- | --- | --- |
| `CD001` | 开 | 被新提交替代的 PR 运行 | `concurrency` 补丁计划 |
| `CD002` | 开 | 重叠或重复的触发器 | 说明 |
| `CD003` | 关 | 仅文档变更上运行的重型检查 | 说明 |
| `CD004` | 开 | 可静态展开的大型 matrix | 审查提示 |
| `CD005` | 关 | 未设置 timeout 的 job | `timeout-minutes` 补丁计划 |
| `CD006` | 开 | 未显式缓存且受支持的 npm、pnpm 或 Bun frozen install | 下载缓存补丁计划 |
| `CD008` | 开 | 保留期长于所需的 artifact | `retention-days` 补丁计划（需人工确认） |

- `CD003` 和 `CD005` 默认关闭。
- `CD002`、`CD003`、`CD004` 仅输出报告，不生成补丁。
- `CD005` 用于限制异常失控任务，不会缩短正常运行时间。
- `CD008` 修改 artifact 存储保留期，不影响 runner 分钟数。
- 附加提示规则 `CD009`（缓存审查）和 `CD010`（重试）可通过 `ci-diet review cache` 和 `ci-diet report --focus retries` 查看。

## 补丁示例（CD006）

对于受支持的 `actions/setup-node@v3`–`@v7` 步骤后紧跟 `npm ci`、存在受跟踪的 manifest 和 lockfile（且未在 `packageManager` 或 `devEngines.packageManager` 中声明 npm）的工作流，`CD006` 仅添加缓存输入：

**修改前**

```yaml
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 22
      - run: npm ci
```

**修改后**

```yaml
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: npm
          cache-dependency-path: package-lock.json
      - run: npm ci
```

`--step 1` 是从 0 开始的 YAML 数组索引（`checkout` 为 `0`，`setup-node` 为 `1`）。pnpm、Bun 及 guard 条件请参阅[插件指南](docs/guide/plugin.md)和[规则规范](docs/spec/rules.md#cd006-npmpnpmbun-download-cache)。

## 常用命令

在要分析的仓库中运行。除非传入 `--network`，否则仅使用本地状态。完整选项请参阅[插件指南](docs/guide/plugin.md#local-optimization-review)。

```bash
ci-diet analyze
ci-diet review list --goal quick-wins
ci-diet review cache
ci-diet review dashboard
ci-diet next --limit 5
ci-diet review rules
ci-diet impact --period monthly
```

| 任务 | 命令 |
| --- | --- |
| 检查环境 | `ci-diet doctor`（离线）或 `ci-diet doctor --network`（检查 `gh` 认证） |
| 检查 PR 新增发现 | `ci-diet pr-check --base origin/main --head HEAD`（[指南](docs/guide/plugin.md#checking-prs-for-new-workflow-candidates)） |
| 离线预览采集范围 | `ci-diet portfolio --preview --profile portfolio.json` |
| 比较多个仓库 | `ci-diet portfolio --profile portfolio.json --network`（[指南](docs/guide/plugin.md#comparing-multiple-repositories)） |
| 生成每周摘要 | `ci-diet digest --checkout . --period weekly --network`（[指南](docs/guide/plugin.md#scheduled-optimization-digests)） |
| 审查发现与规则质量 | `ci-diet review list` 用于记录判定、隐藏条目、查看补丁历史和规则质量（[指南](docs/guide/plugin.md#reviewing-findings-and-rule-quality)） |
| 核对 GitHub 用量 CSV | `ci-diet billing reconcile --help`（[指南](docs/guide/plugin.md#reconcile-github-usage-offline)） |
| 测量已应用的变更 | `ci-diet measure --change CHANGE_ID --suggest` 或 `--saved`（[指南](docs/guide/plugin.md#measuring-an-applied-change)） |
| 导出汇总 JSON | `ci-diet report --contract summary-v1`（[指南](docs/guide/plugin.md#json-export-contract-v1)） |

## 测量与限制

- 在使用真实运行测量之前，所有发现和计划均为估算值。历史或工作流归属不完整时结果可能不准确。
- 依赖缓存会增加 restore 和 save 步骤，其耗时可能超过节省的安装时间；请比较包含缓存步骤的同类 cold/warm 运行。
- `measure` 仅报告所选样本的观察 runner 时间差、成功率和重跑率，不能证明因果关系或复现账单。
- 源文件哈希不匹配、审批过期或策略检查会阻止写入，直至问题解决。

| 指标 | 含义 |
| --- | --- |
| `observedRunnerSeconds` | 已收集运行中观察到的 runner 时间 |
| `modeledRoundedMinutes` | 按 job 向上取整的分钟数（估算值） |
| `listPriceUsd` | 基于配置或内置价格快照的标价估算 |
| `actualBilledUsd` | 经账单数据验证前为 `unknown` |

## 默认 DSH 配置

- **开关**：`preflightEnabled`、`networkEnabled`、`localApplyEnabled` 默认开启；`preflightBlocking` 和 `billingUsage` 默认关闭。
- **规则**：`CD001`、`CD002`、`CD004`、`CD006`、`CD008` 默认开启；`CD003` 和 `CD005` 在显式启用前保持关闭。
- **预检（Preflight）**：在无状态 DSH bash 工具中本地检查受支持的部署命令，跳过无法识别的 shell。
- **网络**：CLI 调用 GitHub API 需要 `--network`。在 DSH 中，`networkEnabled` 控制审查页面的历史同步和实时测量。
- **更新**：使用 `@latest` 重新运行安装命令并重启 DSH。

## 从源码构建

在仓库根目录使用 Bun 构建 CLI 和插件 tarball，将 `<version>` 替换为 `package.json` 中的版本：

```bash
bun install --frozen-lockfile
bun run build
node dist/cli/index.js --version
npm pack --ignore-scripts
dsh plugin --profile web add ./dsh-ci-diet-<version>.tgz
```

若要用源码构建运行上方的 CLI 命令，请在目标仓库目录中用 `node /path/to/dsh-ci-diet/dist/cli/index.js` 代替 `ci-diet`。

## 文档

| 主题 | 文档 |
| --- | --- |
| 安装、设置、CLI、审查与测量 | [插件指南](docs/guide/plugin.md) · [测量](docs/guide/plugin.md#measuring-an-applied-change) |
| 产品范围与契约索引 | [规范索引](docs/spec/README.md) |
| 规则、成本模型、补丁与存储 | [规则](docs/spec/rules.md) · [成本模型](docs/spec/cost-model.md) · [补丁模型](docs/spec/patch-model.md) · [存储](docs/spec/storage.md) |
| 缓存开销测量示例 | [2026-10-25 缓存审查](docs/measurements/2026-10-25-cache-review.md) |
| 发布历史 | [变更日志](CHANGELOG.md) |

## 贡献与许可证

请在 [GitHub Issues](https://github.com/0disoft/dsh-ci-diet/issues) 提交 bug 报告或范围明确的建议。提出规则或契约变更前，请先阅读[插件指南](docs/guide/plugin.md)和[架构决策](docs/spec/decisions.md)。详细规范与公开文档以英语维护。

MIT © Rodisoft
