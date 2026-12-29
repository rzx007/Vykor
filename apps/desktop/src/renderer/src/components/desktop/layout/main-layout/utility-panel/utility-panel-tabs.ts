import type { DesktopShortcutId } from "../../../shell/desktop-shortcuts"
import {
  Bot,
  GitBranch,
  FileText,
  FileImage,
  Folder,
  Globe2,
  MessageCirclePlus,
  PanelsTopLeft,
  SquareTerminal,
  type LucideIcon,
} from "lucide-react"

import type { FileViewerTab } from "@renderer/components/desktop/tools/files/file-viewer"
import type {
  AttachmentSource,
  ImageGallery,
  ImageSource,
} from "@renderer/components/desktop/image-viewer/image-source"

export type UtilityTool =
  | "review"
  | "terminal"
  | "browser"
  | "files"
  | "side-chat"
  | "agents"
  | "workflows"
  | "plugin-app"
  | "desktop-extension"
  | "image"
  | "attachment"

export type UtilityToolRequest = Extract<
  UtilityTool,
  "terminal" | "files" | "browser" | "agents" | "workflows" | "side-chat" | "plugin-app"
>

export type UtilityTab = {
  id: string
  tool: UtilityTool
  title: string
  filePath?: string
  fileIcon?: LucideIcon
  fileType?: FileViewerTab["type"]
  projectPath?: string
  terminalId?: string
  imageSource?: ImageSource
  imageGallery?: ImageGallery
  attachment?: AttachmentSource
}

export const utilityToolMeta: Record<
  UtilityTool,
  { icon: LucideIcon; label: string; shortcut?: DesktopShortcutId }
> = {
  review: { icon: FileText, label: "审阅" },
  terminal: { icon: SquareTerminal, label: "终端", shortcut: "openTerminal" },
  browser: { icon: Globe2, label: "浏览器", shortcut: "openBrowser" },
  files: { icon: Folder, label: "文件", shortcut: "openFiles" },
  "side-chat": { icon: MessageCirclePlus, label: "侧边聊天" },
  agents: { icon: Bot, label: "子智能体" },
  workflows: { icon: GitBranch, label: "编排" },
  "plugin-app": { icon: PanelsTopLeft, label: "应用" },
  "desktop-extension": { icon: PanelsTopLeft, label: "扩展视图" },
  image: { icon: FileImage, label: "图片" },
  attachment: { icon: FileText, label: "文档附件" },
}

export const utilityToolOrder: UtilityTool[] = [
  "agents",
  "review",
  "terminal",
  "browser",
  "files",
  "side-chat",
]
