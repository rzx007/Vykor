# 项目与 Git

[project-resource.ts](./project-resource.ts) 提供 `client.projects`。调用方用已有管理连接查看登记的项目、调整项目资料或在 daemon 工作区操作分支。`inspect({ path })` 返回项目记录、目录可用性、当前分支和分支列表。遇到分支写入回包丢失时，用 `gitState({ path })` 查询原仓库。

[development-resource.ts](./development-resource.ts) 提供 `client.development`。TUI 使用文字形式的 Git 状态、分支和差异，也可查看 Hook（运行到指定事件时执行的命令）。Desktop Git 审阅按会话调用 `isRepository`、`changes` 和 `fileDiff`。这些方法由 daemon 从会话找到实际仓库，再返回当前文件和差异。

项目资料由 daemon 持久保存。Git 状态来自 daemon 工作环境中的仓库。新增项目和工作区 Git 方法放本目录，传输测试放在 [__test__/](./__test__/workspace-resource.test.ts)。
