# 项目与工作目录

管理项目列表、属性、工作目录重绑定和桌面 Git 工作树创建。

## 入口与流程

`ProjectApplicationService` 验证目录，检查会话与终端是否空闲后执行重绑定；桌面工作树函数通过现有工作树能力创建并返回目录。

管理端登记时检查项目目录及其 Agent 所用的本机或 WSL 环境，同时返回当前 Git 分支与本地分支清单。切换和新建分支各派发一次。新分支名冲突时从 `-2` 起选择下一个可用名称。回包丢失时可以读取原目录的 Git 状态进行核对。

## 状态归属

项目记录由项目接口保存，仓库和工作树位于文件系统，活跃会话与终端由运行服务持有。

## 主要文件

| 文件 | 主要接口或用途 |
| --- | --- |
| [desktop-git-workspaces.ts](./desktop-git-workspaces.ts) | `createDesktopGitWorktree` |
| [project-application-service.ts](./project-application-service.ts) | `ProjectOperations`、`ProjectApplicationService` |
| [workspace-git.ts](./workspace-git.ts) | 将 Git 操作发往对应的执行环境，禁用交互和 Git hooks，读取和切换分支 |

## 测试与维护

项目范围的检查与协调放在这里；Git 命令默认实现放在 default-services/projects。

测试放在本分类同层的 `__test__/`；覆盖多个子分类的测试放在共同上层的 `__test__/`。迁移文件时同步导入、公开入口和文档链接。
普通会话工作区由 [ordinary-workspace.ts](./ordinary-workspace.ts) 准备。后台提供已核验的项目路径、受管目录根和稳定会话 ID。Git 工作树复用已有创建器，接回目录前检查主仓库、工作树顶层和分支。原有 Desktop 工作树登记继续由会话仓库读取。

创建路由持久保存目录计划及首次核实的 Git 起点；项目外目录计划必须仍属于当前受管根。Git 只建出分支而未完成检出时，同 ID 重试仅复用仍指向所记起点的分支，不覆盖或删除被用户修改的分支。缺少起点的旧未完成计划不能据此接管遗留分支。
