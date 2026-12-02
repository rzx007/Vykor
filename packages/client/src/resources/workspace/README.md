# 项目与 Git

[project-resource.ts](./project-resource.ts) 提供 `client.projects`。调用方用已有管理连接查看登记的项目、调整项目资料或在 daemon 工作区操作分支。`inspect({ path })` 返回项目记录、目录可用性、当前分支和分支列表。遇到分支写入回包丢失时，用 `gitState({ path })` 查询原仓库。

工作目录页用原连接调用 `listWorktrees`、`setWorktreeDisposable` 和 `cleanupWorktree`。daemon 按其实际仓库检查能否清理，并保存清理状态和会话绑定。清理请求只带目录编号。`cleanupWorktree` 收到 daemon 的已清理回执才返回成功；结果不明时先读取同一连接的列表。 [工作目录资源测试](./__test__/worktree-resource.test.ts)

Git 设置页使用可信桌面文档的现有连接调用 `gitSettings` 和 `updateGitIdentity`。读取结果包含原库、登记目录、Git 配置位置和所选执行环境的核对标识 `target`。保存携带该标识和原姓名与邮箱。结果不明时重新读取同一目标的配置。WSL 全局 Git 身份要求覆盖全部项目的桌面授权。

[development-resource.ts](./development-resource.ts) 提供 `client.development`。TUI 使用文字形式的 Git 状态、分支和差异，也可查看 Hook（运行到指定事件时执行的命令）。Desktop Git 审阅按会话调用 `isRepository`、`changes` 和 `fileDiff`。这些方法由 daemon 从会话找到实际仓库，再返回当前文件和差异。

项目资料由 daemon 持久保存。Git 状态来自 daemon 工作环境中的仓库。新增项目和工作区 Git 方法放本目录，传输测试放在 [__test__/](./__test__/workspace-resource.test.ts)。
