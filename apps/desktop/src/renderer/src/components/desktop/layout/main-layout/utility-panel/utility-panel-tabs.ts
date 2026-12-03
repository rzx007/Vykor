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
  { icon: LucideIcon; label: string; shortcut?: string }
> = {
  review: { icon: FileText, label: "审阅", shortcut: "Ctrl+Shift+G" },
  terminal: { icon: SquareTerminal, label: "终端", shortcut: "Ctrl+`" },
  browser: { icon: Globe2, label: "浏览器", shortcut: "Ctrl+T" },
  files: { icon: Folder, label: "文件", shortcut: "Ctrl+P" },
  "side-chat": { icon: MessageCirclePlus, label: "侧边聊天", shortcut: "Ctrl+Alt+S" },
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
