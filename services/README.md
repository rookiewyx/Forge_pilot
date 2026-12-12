# 独立服务

## code-index-service

M2 索引进程使用 Node 24 SQLite FTS5 Trigram 和 Tree-sitter WASM。`npm run index:build` 从各仓已提交的 HEAD 索引文本，更新单仓时同一事务替换全文索引及符号表。`npm run index:start` 启动本机只读 API。服务端、ForgePilot 插件分别检查查询仓库范围。

| 接口 | 用途 |
| --- | --- |
| `POST /search` | 在授权仓库中查找字面量，返回仓库、提交、路径、行号和片段 |
| `POST /impact` | 按符号查询定义与调用，或按基线提交和补丁行范围计算改动影响面 |
| `POST /file` | 读取授权仓库的索引快照，支持按行分页和指定提交 |

索引范围是配置仓库的已跟踪 UTF-8 文本（每文件上限 512 KiB）。AST 覆盖 JavaScript、TypeScript、JSX 和 TSX 的静态 ESM 导出、导入，以及可解析的直接调用和命名空间调用。模块解析采用本仓相对路径与 Git 快照中 `package.json` 的包名，复杂重导出、路径别名和动态调用建议人工复核。评审卡绑定沙箱实际使用的基线提交。

SQLite 为本地运行方案。`SearchBackend` 是接入其他全文检索实现的边界。 [配置与启动](../README.md#m2-企业检索与评审)
