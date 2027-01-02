export type DownloadRecord = {
  id: string
  source: { kind: "browser" } | { kind: "plugin"; name: string }
  time: number
  filename: string
  received: number
  total: number
  state: "progressing" | "completed" | "cancelled" | "interrupted"
}
export type DownloadAction = { action: "clear" } | { action: "open" | "reveal" | "cancel"; id: string }
export type Downloads = {
  list(): Promise<DownloadRecord[]>
  action(request: DownloadAction): Promise<boolean>
  onChanged(listener: () => void): () => void
}
