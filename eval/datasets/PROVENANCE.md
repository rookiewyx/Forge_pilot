# 评测题目来源与边界

[单仓题库](tasks.json) 有 22 道本地黑盒工单。电商计费、网关和工作流三个自建工程各有 6 道。另有 4 道题使用经裁剪和改写的开源库样例。下列链接供核对相应行为，没有将这些上游仓库或提交直接作为本轮评测输入。

| 题号 | 可核对的上游行为 | 本地题目约定 |
|---|---|---|
| `oc-01` | [Commander PR #2339](https://github.com/tj/commander.js/pull/2339) 讨论如何处理无歧义的负数参数 | 覆盖选项值、位置参数和变长参数中的负整数与负小数 |
| `oc-02` | [Commander 变长选项测试](https://github.com/tj/commander.js/blob/master/tests/options.variadic.test.js) 覆盖显式参数替代默认数组 | 以标签数组为例，兼顾连续值与重复指定选项 |
| `od-01` | [Day.js 月末修复](https://github.com/iamkun/dayjs/commit/d058f4a) 和 [日期操作测试](https://github.com/iamkun/dayjs/blob/dev/test/manipulate.test.js) 涉及月末边界 | 自建案例检查月底、闰年以及跨月加减 |
| `od-02` | [Day.js 的 monthDiff 实现](https://github.com/iamkun/dayjs/blob/dev/src/utils.js) 使用日历月锚点 | 本地参考实现与上游选择日期方向的规则有差异，1.5 个月是本地工单的明确验收值 |

`ossReference` 是行为说明。以上样例没有逐题绑定上游缺陷版本和修复提交，不能声称完成了四次上游真实 PR 复现。分支链接可能更新，本轮固定输入以本地 `datasetVersion` 摘要为准。

[跨仓题库](cross-repo-tasks.json) 另有 4 道自建契约题，使用 `checkout-service` 与 `pricing-sdk` 的独立快照。跨仓结果单列，未计入 22 题的消融成绩。

## 输入与裁判

1. 复制种子工程并加入可见文件，通过 `bugMutations` 注入缺陷，按题目要求处理换行，然后建立临时 Git 快照。
2. 模型接收 `description` 和本组工具、工作流提示词。评测侧保留标题、变异内容、参考代码与隐藏测试。
3. 运行后记录变更，容器内重新检出缺陷快照，仅覆盖未受保护的改动，注入隐藏测试并执行 `node --test`。没有可回放的生产改动时不执行第二阶段。
4. `eval:validate` 和 `eval:m2 -- --validate` 分别检查缺陷版本失败、参考版本成功。它们能检查题目是否可区分，无法保证隐藏用例覆盖所有业务要求。
