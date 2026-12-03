# 本机工作区文件、Git 与系统打开入口

本目录处理本机工作区的文件列表、预览、保存、复制路径、系统打开和 Git 审阅，也负责用系统关联程序打开会话附件。

## 入口与流程

`workspace-service.ts` 从 IPC 接收当前项目和目标路径，交给 `workspace-path.ts` 分类，再解析实际文件位置并检查是否仍在允许根内；通过后返回文件内容或预览字节。写入只允许当前项目。`opener-service.ts` 和同类辅助文件负责系统打开方式、图标与进程参数。

文件面板向 Electron Main 提交本机根路径。主进程用 `node:fs` 递归列出目录，读取文本和预览字节，并保存修改。这些操作支持离线使用。

[ipc.ts](./ipc.ts) 注册会话附件的系统打开入口。[attachment-open.ts](./attachment-open.ts) 核对发起窗口和原会话，用原会话的 SDK 按大小限制下载附件。临时落盘后再次核对原会话是否仍能访问该附件，再调用 `shell.openPath` 交给系统关联程序。主进程负责清理临时目录。附件预览和另存为由页面用原会话 SDK 读取，另存为交给 Chromium 下载。

[ipc.ts](./ipc.ts) 注册本机 Git 仓库检查、改动清单和文件 diff。打开尚未进入会话的本机项目或草稿时，界面通过这些入口读取本机仓库，daemon 离线时也能使用。仓库和改动状态保存在本机，Main 返回当次读取结果。[会话 Git 审阅](../../../renderer/src/lib/git-changes-query.ts) 通过当前连接的 SDK 直接请求 daemon，由 daemon 核对会话并在 Agent 所在环境读取仓库。连接失效时，界面取消旧请求。

显式预览项目外文件时，主进程直接核对目标文件，项目目录无法读取时仍可打开目标。项目内预览、保存和目录列举继续检查项目目录。

允许根由本机启动的 `configureAllowedRoots({configDir,workspacesDir})` 注入；未注入时从进程已固定的数据根计算。额外访问范围包括个人 skills、USER.md、规范 workspaces/channels 以及明确注入的工作区根。读取、显示路径和系统打开会先用 `resolveManagedHistoryPath` 把受管历史路径解析到当前位置，然后继续原分类、realpath 和允许范围检查。旧来源和 excludedRoots 不加入文件允许根；原有显式外部文件打开规则仍适用。

绝对路径未命中允许根时返回拒绝，不会剥去开头的斜杠后当作项目相对路径。Windows 盘符映射只使用允许根自身的盘符；路径分类和实际文件位置复查均区分 Windows 与 POSIX 路径，避免借用进程盘符扩大范围。

## 状态与新增代码

`WorkspaceService` 持有允许根与正在保存的文件集合。文件内容保存在调用方指定的位置，附件资产和引用由 daemon 保存，Main 只管理系统打开所需的临时副本。同类文件访问和本机 Git 入口放在这里，纯路径规则放在 `workspace-path.ts`。新增测试放在 `__test__/`。
