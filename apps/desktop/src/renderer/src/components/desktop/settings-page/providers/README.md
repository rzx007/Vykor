# 模型供应商设置

供应商列表、连接、自定义表单、默认模型与请求头。

## 放置边界

供应商专属的表单和校验归此类；模型实际调用和密钥存储留在已有服务。

组件、模型、类型和 hook 按本功能共同维护。测试、测试辅助文件和基准测试统一放在同级 `__test__`，沿用被测功能的文件名。

## 主要文件

- [provider-settings.tsx](provider-settings.tsx)
- [provider-settings-list.tsx](provider-settings-list.tsx)
- [provider-connection-dialog.tsx](provider-connection-dialog.tsx)
- [custom-provider-dialog.tsx](custom-provider-dialog.tsx)：添加和编辑供应商。先填写连接信息，再添加模型及可选请求头。已声明的模型参数在重新打开时展开。
- [provider-dialog-form.tsx](provider-dialog-form.tsx)：两个连接表单共用的滚动布局、保存栏与密钥输入。已保存的密钥显示固定掩码，只有输入新值才提示验证费用。
- [provider-defaults-control.tsx](provider-defaults-control.tsx)：默认模型入口。首次读取后，供应商、模型和思考方式的选择会自动保存，只影响新对话。

断开或删除确认窗口使用打开时看到的默认模型版本。后台返回实际使用的默认供应商及设置保存的供应商，任一指向待移除连接时需要选择替代结果。版本变化时需要重新打开确认窗口。移除请求失败后，页面重新读取供应商列表和默认模型，供用户核对当前状态。

## 默认模型布局

模型信息与更换入口在上方，说明收进标题旁的 tooltip。输入能力读取 `ModelInfo.inputModalities` 与明确的图片能力，以文本、图片、视频、音频、PDF 图标展示，悬停或键盘聚焦可查看含义；不猜测未知的多模态能力，不展示保存状态标签。

思考方式使用单行分段控件，窄容器允许在控件内部横向滚动。模型详情独占底部一行，复用 beUI Collapsible 按需展开，避免详情挤压思考选项。

选择立即反映在界面，停止切换 400 毫秒后合并保存。切回原值会取消待发送的选择，离开设置时仍有效的连接会提交最后一次选择。重新进入时先等待同一连接的前次保存完成。加载、草稿和请求状态由 `ProviderDefaultsControl` 持有。它通过 SDK 的 `providers.updateDefaultModel` 提交原版本。连接失效后停止该连接的读写。回包丢失时读回原 daemon 的设置，版本已变且供应商、模型、思考方式匹配并处于启用状态时才确认保存，无法证实的操作显示待核对。

[供应商页面服务](./provider-settings-service.ts) 在同一条授权连接上读取已脱敏的凭据状态、模型目录和供应商配置，再组合成列表。输入的密钥只发送给负责保存的 daemon。删除或断开供应商提交用户看到的默认模型版本与明确选择的替代项。

## 维护约定

新增独立子功能时同步补充 README 和父级导航。移动文件时更新导入、动态导入与测试 mock，不保留旧路径转发文件。完整规则见 [Desktop 协作约定](../../AGENTS.md)。
