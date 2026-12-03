# 附件与办公文件

定义附件引用以及办公文件交互数据，导出附件共用的图片预览检查。

## 主要文件

| 文件 | 主要导出 |
| --- | --- |
| [attachment.ts](./attachment.ts) | 统一导出本分类的类型与函数 |
| [office.ts](./office.ts) | `OfficePreview` |

## 入口与处理步骤

主要入口或定义见 [attachment.ts](./attachment.ts)。

上层创建附件或办公文件请求，按公共字段传输，再由对应的资源服务处理实际内容。

Desktop 从 `@vykor/protocol` 取得图片文件头、尺寸和帧数的检查函数。规则由 [Domain 附件契约](../../../domain-contracts/src/attachments/README.md) 维护。

## 状态放在哪里

这里只定义和校验传输数据；业务数据由 Services 保存，客户端展示状态由 Client 保存。

`AttachmentDraftStatus` 说明原普通凭据内的上传结果：`unknown`、`uploading`、`failed`、`discarded` 或包含 ready `asset` 的 `ready`。`parseAttachmentDraftStatus` 核对返回形状并复用资产校验；草稿记录由 daemon 内存保管，仅在原凭据有效期间可查询。

## 新代码与测试

与本目录职责一起修改的代码放在这里；跨分类的公共入口由上层目录组织。

新增测试放在本目录的 `__test__/`；跨分类用例放在共同目录的 `__test__/`。
