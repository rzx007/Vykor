# 本机图片预览检查

本机工作区预览和自定义起始页图片调用 `evaluateInspectedImagePreview`。它先用 daemon 也使用的共享检查读取签名、尺寸和帧数，再核对预览上限。PNG、JPEG、WebP 和 AVIF 还检查 Desktop 解码器识别的格式和尺寸。文件读取、首帧提取和原生预览由调用方处理。

`inspect-safe-image-layout.test.ts` 用同一组实际图片、超限头部及截断文件核对 Desktop 和 daemon 的规则。共用格式规则在 [附件契约](../../../../../../packages/domain-contracts/src/attachments/README.md)，本目录只放 Desktop 解码器相关检查。
