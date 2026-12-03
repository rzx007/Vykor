# 桌面设置服务

此目录负责本机设置、文件和系统操作。`ipc.ts` 注册本机入口，`settings-service.ts` 通过 `desktop-preferences.ts` 读取和保存离线偏好。Git 设置页通过会话连接读取和清理 daemon 管理的独立工作目录。


其他设置服务分别处理权限、终端、Git、通知、配置迁移和数据维护。同类设置的输入校验与后台调用放在对应服务，纯桌面字段及调用类型放在 `src/shared`。新测试放在同级 `__test__`。

[桌面设置页](../../../renderer/src/components/desktop/settings-page/README.md) 从获准的主窗口通过 `@rzx/client` 读写运行环境、权限和隔离、个性化、用量与预算、清理和诊断详情。daemon 在原项目和运行环境核对设置版本并保存。Main 负责选择及读写导入导出文件、打开已登记本机 daemon 的规则及记忆目录、重启和撤销浏览器授权。配置迁移页面直连 daemon 获取预览、导出数据及应用配置，Main 提供文件选择和读写。用量导出直接格式化并保存页面已读取的报告。Main 每分钟从后台读取预算和本月用量，按会话库、月份和阈值对系统通知去重。

消息链接打开方式通过 `getLinkOpeningMode`、`updateLinkOpeningMode` 直接读写本机 `desktop-preferences.json`，取值为询问、内置或系统浏览器；不访问 daemon，也不修改其配置。旧配置和无效值回退为询问，写入时拒绝未知值；其他偏好保存不会清除该选择。

「生成交互界面（Beta）」也保存在 `desktop-preferences.json`，只有已保存的 `true` 表示开启。更新成功后，设置 IPC 向各窗口通知实际保存值。

`desktop-preferences-storage.ts` 同时保存最近的原生通知目标，供桌面重启后的通知激活查找原会话和待处理请求。只保留最近 1,000 条，读取时丢弃结构无效的目标；未确认的回复文字仅在本机保存，后台确认后清除。通知动作仍由 `../tray/notification-actions.ts` 处理，设置目录不执行授权。`__test__/notification-targets.test.ts` 使用实际文件验证无关设置保存不会丢失目标，成功后可清除回复文字。

`git-settings-service.ts` 读取 Git 版本和提交身份，保存显示偏好及目录选择。项目 Git 使用调用窗口的会话凭据读取登记路径和实际运行环境。Main 确认同一个本机 daemon，提交前再次核对项目路径和窗口授权。纯本机全局 Git 身份可离线保存。任务新建的工作目录由 daemon 管理，旧目录位置偏好按保存值显示。

`personalization-management-service.ts` 用调用窗口的会话凭据向 daemon 查询项目规则和记忆目录。Main 在授权有效且确认本机路径后，才打开规则文件或创建并打开记忆目录。

`git-settings-storage.ts` 将 Git 偏好保存在数据根的 desktop 分类。旧 userData 文件经摘要核对后导入，旧工作目录登记保留在同一份文件中供 daemon 核对。设置页在用户明确保存启用了自动清理的偏好后，通过当前会话连接提交清理。

备份从 `maintenance-settings-service.ts` 进入 `desktop-backup-service.ts`。创建、校验和恢复要求当前窗口能访问整个会话库。选目录时固定原窗口连接，Main 在同一个本机 daemon 上完成各步骤，并在写入前和发布目录前重新核对连接。先等窗口提交便签与恢复稿，再把 Electron 便签快照和 daemon 会话快照写入目标旁的暂存目录。两个组件都通过校验后，主进程才写成对的清单、发布目录并在原数据根更新备份历史。恢复同样通过暂存目录发布。旧版清单先走后台备份验证并解包，再由 Electron 将旧便签导入 `data/desktop/notes/`。恢复内容保存在选定的空目录，正使用的数据和旧备份原件按原路径保留。

`data-root-settings-service.ts` / `data-root-settings-ipc.ts` 提供整根维护，home、Documents、userData 均由宿主确定，renderer 只选择完整目标或迁移记录。整库授权的桌面可离线恢复，项目限定的桌面在读取或修改整库前由 Main 拒绝。迁移复用服务器协调器及最终业务 flush、新扫描和封门。封门后成功和回退都恢复原始外部环境来源、以首位目标参数重启 Desktop，不复用旧客户端、不再次 flush sealed renderer。未完成导出的失败仅在协调器确认原 source 身份、无 pending 且未封门时恢复交互，保留内存草稿允许重试；恢复失败保持冻结并提供本记录恢复重试。旧 switchData 与 session 只切库接口明确返回整根迁移提示，不再追加 sessions.db，备份页也不再提供旧切库按钮。

“关闭窗口并恢复”在最后业务保存失败时，同样核对原目录身份与根选择记录；尚未封门、没有待恢复迁移且原根未变，才解除操作暂停并把保存失败返回页面，用户可继续编辑和重试。有效根按进程初始化时的显式参数、原始环境、保存记录优先级重新计算，合法覆盖其他保存根不影响重试；记录不可读、待恢复迁移、移动标记、有效选中根改变或原目录被替换都不放行。无法确认时，主进程持续保留原生恢复对话框，提供按当前 pending 记录恢复和重新检查原根的入口，不依赖已经冻结的页面。只有重新确认原根安全后才恢复页面，内存草稿始终保留。`__test__/data-root-recovery-export.test.ts` 从设置 IPC 经过实际操作门和窗口保存回执覆盖这些分支。
