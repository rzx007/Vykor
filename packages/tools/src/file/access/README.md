# 文件访问检查

检查执行环境路径、宿主管理文件和文件修改权限。

## 主要文件

| 文件 | 主要导出 |
| --- | --- |
| [environment-path.ts](./environment-path.ts) | `resolveToolPathInContext` |
| [file-mutation-guard.ts](./file-mutation-guard.ts) | `SYSTEM_DIR_PREFIXES`、`isSystemPath` |
| [managed-persistence-path.ts](./managed-persistence-path.ts) | `resolvedManagedPersistencePathKind` 判断实际写入目标，`managedPersistencePathKind` 用于按宿主路径分类 |
| [sandbox-guard.ts](./sandbox-guard.ts) | `sandboxPathDecision`、`sandboxPathError` |

## 入口与处理步骤

主要入口或定义见 [environment-path.ts](./environment-path.ts)。

工具解析目标路径后，先调用这些规则确认访问方式和可修改范围，再进入实际文件操作。

会话内置工具在审批前解析实际文件路径。跨目录补丁一次提交所有工作区外目标，文件搜索提交实际搜索目录。收到当前会话的批准后，工具在派发前复核目标，并将授权范围带入本次调用的沙箱检查。

通用文件工具在写入检查中识别用户配置和项目记忆文件。Native 目录别名会解析为实际宿主路径。WSL 先解析执行路径，再将宿主挂载映射回来。普通工作区批准不会授予受管文件的写入权限。

`resolveToolPathInContext` 先通过用户根的 path-map 重定位 Native 受管历史路径，再使用现有执行环境的路径转换；例如 Windows 旧路径先变成当前 Native 路径，再映射为 WSL 路径。相对路径和原生 WSL 路径沿用原转换，后续 sandbox、工具权限与文件限制继续检查实际目标，映射不增加允许目录，也不处理 Shell 文本。

## 状态放在哪里

单次调用保存输入、取消信号和执行结果；文件、进程及任务状态由注入的宿主接口或目标系统保存。

## 新代码与测试

与本目录职责一起修改的代码放在这里；跨分类的公共入口由上层目录组织。

测试位于 [`__test__/`](./__test__)；只覆盖下级分类的测试放在对应分类的 `__test__/`。
