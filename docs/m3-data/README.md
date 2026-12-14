# ForgePilot M3 工单数据下载清单

核对日期为 2026-12-14。先用 [36 条中文工单索引](zh-issues.csv) 练习读懂工单与追问。用 NLBSE 训练集做分类基线。把 [43 道 JS/TS 修复题索引](js-ts-eval.csv) 留给独立评测。两个 CSV 只存定位信息和筛选备注，原始工单、人员信息、补丁与模型权重没有写入项目。

## 下载入口

| 用途 | 来源与下载 | 实际核对情况 |
|---|---|---|
| 中文字段抽取与追问 | [Ant Design](https://github.com/ant-design/ant-design/issues/56230) · [Element Plus](https://github.com/element-plus/element-plus/issues/23201) · [Apache ECharts](https://github.com/apache/echarts/issues/21426) | 各 12 条，见索引中的网页和 JSON 链接 |
| 工单分类 | [NLBSE 2024 官方项目](https://github.com/nlbse2024/issue-report-classification) · [训练 CSV，3.68 MB](https://raw.githubusercontent.com/nlbse2024/issue-report-classification/main/data/issues_train.csv) · [测试 CSV，3.45 MB](https://raw.githubusercontent.com/nlbse2024/issue-report-classification/main/data/issues_test.csv) | 两份 CSV 已读入内存校验。各有 1,500 条，bug、feature、question 各 500 条，含仓库、创建时间、标签、标题与正文 |
| 复现步骤与缺陷描述 | [Zenodo · MSR Dataset 2025](https://zenodo.org/records/14253166) · [带复现步骤的 CSV，57.3 MB](https://zenodo.org/records/14253166/files/CSV_Bug_reports_with_steps_to_reproduce%20%281%29.csv?download=1) | 抽查了文件头，有 Bug report、summary、bug_id 等列，另含作者等字段。建议按 bug_id 去重后复核，不假设每行都有独立的复现、实际与预期标签 |
| 工单关联和讨论历史 | [Zenodo · The Public Jira Dataset v7](https://zenodo.org/records/15719919) · [ZIP，5.8 GB](https://zenodo.org/records/15719919/files/2025-06-23%20ThePublicJiraDataset.zip?download=1) | 官方记录约 270 万条工单，含变更、评论、工单关联。核对了 ZIP 文件头和大小。MongoDB 导出格式，首轮无需下载 |
| 独立修复评测 | [SWE-bench Multilingual 说明](https://www.swebench.com/multilingual.html) · [Hugging Face 文件页](https://huggingface.co/datasets/SWE-bench/SWE-bench_Multilingual/tree/main/data) · [测试 Parquet，1.88 MB](https://huggingface.co/datasets/SWE-bench/SWE-bench_Multilingual/resolve/main/data/test-00000-of-00001.parquet?download=true) | 实读 300 条，按官方仓库清单筛出 43 条 JS/TS 任务。Multilingual 指编程语言。表格之外还需独立准备依赖和测试环境 |

## 中文工单怎么用

打开 [zh-issues.csv](zh-issues.csv)，`issue_url` 看原文，`json_url` 读取同一条工单的 [GitHub JSON](https://docs.github.com/en/rest/issues/issues#get-an-issue)。每个项目选 10 条字段抽取候选、2 条追问候选。标题含中文，正文采用带复现步骤、预期与实际结果的模板。三栏均有中文内容的 30 条仍需人工核对语义。另 6 条存在视频、截图、在线示例依赖或占位符。标签是筛选建议，尚未作为定稿标注。

- **正常工单**可从 [Ant Design #56230](https://github.com/ant-design/ant-design/issues/56230) 开始，核对用户操作、版本差异和预期结果能否从正文找到依据。
- **缺失信息**可看 [Ant Design #55970](https://github.com/ant-design/ant-design/issues/55970)。复现步骤依赖视频。仅能读取文字的模型可以问“请按顺序写出打开弹窗、切换页面状态和关闭弹窗的操作步骤。”
- **避免误问**可看 [ECharts #20917](https://github.com/apache/echarts/issues/20917)。实际表现一栏为占位符，但标题和其他段落可能已提到报错。先通读全文，只追问真正缺少且会影响定位的信息。

筛选使用公开仓库、已关闭的 Issue 和 [linked:pr](https://docs.github.com/en/search-github/searching-on-github/searching-issues-and-pull-requests#search-for-linked-issues-and-pull-requests)。Ant Design 与 Element Plus 按 2024 至 2025 年创建时间筛选，ECharts 覆盖 2022 至 2025 年。关联 PR 只证明存在关闭引用，未逐条确认合并、测试或可复现性。

直接打开 [#55970 网页](https://github.com/ant-design/ant-design/issues/55970) 即可查看正文。也可以在项目根目录运行以下 PowerShell 示例，尝试读取一条中文工单的标题和正文。本次核对时 GitHub 的匿名请求遇到限流，已通过 GitHub 连接器和网页核对该工单。如果触发[访问频率限制](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)，先用网页查看，按响应头指定的时间等待后再调用。

```powershell
$sample = Import-Csv -Encoding UTF8 .\docs\m3-data\zh-issues.csv |
  Where-Object { $_.issue_number -eq '55970' } |
  Select-Object -First 1
try {
  Invoke-RestMethod -Uri $sample.json_url -Headers @{ 'User-Agent' = 'ForgePilot-M3' } -ErrorAction Stop |
    Select-Object title, body
} catch {
  Write-Warning "暂时无法获取 JSON，可打开原文 $($sample.issue_url)"
}
```

## 训练和评测怎么分开

1. **先保留测试集。** NLBSE 的官方测试集单独存放。M2.5 的 22 题与 4 道跨仓题、下方 43 道真实修复题均只做评测。原工单、翻译、改写、删字段版本放在同一分组，避免近重复跨集合。独立评测题及解答不要进入训练或长期记忆。
2. **先标 36 条中文工单。** 分别记录现象、触发条件、实际结果、预期结果、缺失项和需要向用户提出的问题。内容未知时留空。把支持判断的原文位置和人工复核意见保存在标注侧。不能通过附件推断的事实不要补写。
3. **对齐分类标签。** NLBSE 的 bug 可用作修复候选，question 需确认是否属于代码问答。feature 表示功能需求，不能直接转成重构。重构和评审意图需另行标注。先使用标题与初始正文，标签、解决方案、后续评论与补丁不作为分类输入。
4. **评测追问质量。** 记录缺失项召回率、信息充分时误追问率和字段抽取正确率。36 条集中在前端组件，后续需补充后端与自然语言短工单。按仓库或原始工单分组划分，评测样本需独立复核。

## 43 道 JS/TS 修复题

[评测候选 CSV](js-ts-eval.csv) 记录任务 ID、原仓库、基线提交和 PR 链接。原始表格中的 `problem_statement`、`patch`、`test_patch` 和 `FAIL_TO_PASS` 在所选记录中均有值。[任务编号格式](https://www.swebench.com/SWE-bench/guides/datasets/) 用于构造 PR 链接。补丁与测试留给裁判。示例可看 [Axios PR #4731](https://github.com/axios/axios/pull/4731)。

| 仓库 | Preact | Axios | Babel | Docusaurus | Vue Core | Three.js | Immutable.js |
|---|---:|---:|---:|---:|---:|---:|---:|
| 任务数 | 17 | 6 | 5 | 5 | 5 | 3 | 2 |

所有条目的 `local_status` 初始为 `not_reproduced`。先选少量样例准备测试环境，要求基线失败、参考修复通过、已有测试无回退，再纳入可执行评测。不要直接在宿主机运行表格里的脚本。

## 来源与数据使用

- 两个 Zenodo 条目的元数据均标注 CC BY 4.0。保留原始记录、作者、版本、许可与处理说明。SWE-bench Multilingual 的 [数据卡](https://huggingface.co/datasets/SWE-bench/SWE-bench_Multilingual) 标注 MIT。
- NLBSE 仓库本次读取的 [LICENSE](https://github.com/nlbse2024/issue-report-classification/blob/main/LICENSE) 为空。使用其数据时遵循项目引用说明，公开训练或发布前另行核对授权范围。GitHub 工单与第三方附件逐源核对，网站能访问不代表已获所有再利用许可。
- 下载的文本可能包含账号、邮箱、密钥和内部路径。先做字段白名单、脱敏与人工抽查，云端训练只传审核后的样本。外部链接、代码和脚本都当作未受信任的数据处理。

### 本次读取的 SHA-256 摘要

上游分支链接可能更新。下载内容不一致时先核对版本。

| 文件 | SHA-256 |
|---|---|
| NLBSE 训练集 | `18dc42a30aa33dccadb723ad3baeb164d38bff521496f985ca2791c26b8939f5` |
| NLBSE 测试集 | `4f7d8619d4e5adbea126e548fd8c214449288f3a93bb3bc130c54cd307af7e85` |
| SWE-bench Multilingual 测试集 | `92abca7cb527b41a9f66d03a26ce441ff7319e3a49f985998fd56be4bb9b08b2` |
