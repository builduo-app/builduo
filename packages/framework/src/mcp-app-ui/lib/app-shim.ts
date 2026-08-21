/**
 * Minimal postMessage-based App shim compatible with @modelcontextprotocol/ext-apps.
 *
 * Communicates with the parent (host) iframe via postMessage.
 * Ceiling: if ext-apps protocol changes, this shim needs updating.
 */

type ToolResult = { content?: Array<{ type: string; text: string }> }
type ToolCallRequest = { name: string; arguments: Record<string, unknown> }
type FormModeInfo = { toolName: string; inputSchema?: Record<string, unknown>; customHtml?: string }

export class App {
  name: string
  version: string
  ontoolresult: ((result: ToolResult) => void) | null = null
  onformmode: ((info: FormModeInfo) => void) | null = null

  constructor(opts: { name: string; version: string }) {
    this.name = opts.name
    this.version = opts.version
  }

  connect(): void {
    window.addEventListener('message', (e: MessageEvent) => {
      if (e.data?.type === 'tool_result' && this.ontoolresult) {
        this.ontoolresult(e.data.result)
      }
      if (e.data?.type === 'mcp-app-tool-result' && this.ontoolresult) {
        this.ontoolresult(e.data.toolResult)
      }
      if (e.data?.type === 'mcp-app-form-mode' && this.onformmode) {
        this.onformmode({ toolName: e.data.toolName, inputSchema: e.data.inputSchema, customHtml: e.data.customHtml })
      }
    })
    // Signal host we're ready
    window.parent?.postMessage({ type: 'mcp-app-ready' }, '*')
  }

  callServerTool(req: ToolCallRequest): Promise<ToolResult> {
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID()
      const handler = (e: MessageEvent) => {
        if (e.data?.type === 'mcp-app-tool-response' && e.data.id === id) {
          window.removeEventListener('message', handler)
          if (e.data.error) reject(new Error(e.data.error))
          else resolve(e.data.result)
        }
      }
      window.addEventListener('message', handler)
      window.parent?.postMessage(
        { type: 'mcp-app-tool-call', id, name: req.name, arguments: req.arguments },
        '*',
      )
    })
  }
}
