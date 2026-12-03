# 附件资源契约

统一附件资源、用户引用、转换结果、聊天来源和大小限制的数据形状，并提供共享图片预览检查。

| 文件 | 用途 |
| --- | --- |
| [index.ts](index.ts) | `@vykor/domain-contracts/attachments` 公开入口 |
| [records.ts](records.ts) | 资源、输入引用、转换结果、来源及上传限制类型 |
| [storage-maintenance.ts](storage-maintenance.ts) | daemon 返回的附件存储检查、修复及清理报告 |
| [validation.ts](validation.ts) | 校验限制之间的关系、资源记录必需字段及聊天来源 |
| [media-types.ts](media-types.ts) | Office 媒体类型和按文件扩展名判断格式的 `officeFormat` |
| [image-preview.ts](image-preview.ts) | 根据文件名识别图片格式，核对文件头，按边长、累计像素和帧数判定能否预览 |
| [image-layout.ts](image-layout.ts) | `inspectImagePreviewLayout` 从图片字节读取宽、高和帧数 |

调用方用 `parseAttachmentLimits` 校验限制，用 `parseAttachmentAssetRecord` 校验资源记录；已就绪或已删除的资源必须带媒体类型、大小和摘要。`officeFormat` 只根据文件名识别扩展名，不读取文件内容。

预览调用方将字节和预期格式交给 `inspectImagePreviewLayout`。函数核对文件头并返回宽、高和帧数，无需解码像素。无法核实帧数的 AVIF 序列会被拒绝。`isSafeImagePreviewLayout` 对每边设 8192 像素上限，对宽 × 高 × 帧数设 16777216 像素上限，对帧数设 64 帧上限。

文件正文、上传进度、转换作业和资源记录由消费方保存，本目录不上传或转换附件。新增附件定义和校验放本目录，测试建议放同层 `__test__/`。
