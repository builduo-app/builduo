import { escapeHtml, escapeAttr } from '../lib/escape.js'

export interface ButtonAction {
  tool: string
  args?: Record<string, unknown>
  argsFromRow?: string[]
}

export interface ButtonSchema {
  type: 'button'
  label: string
  action: ButtonAction
  variant?: 'default' | 'destructive' | 'outline' | 'ghost'
  confirm?: string
}

export function renderButton(c: ButtonSchema): string {
  const cls = 'btn-' + (c.variant || 'default')
  const actionJson = escapeAttr(JSON.stringify(c.action))
  const confirmAttr = c.confirm ? ` data-confirm="${escapeAttr(c.confirm)}"` : ''
  return `<button class="${cls}" data-action='${actionJson}'${confirmAttr}>${escapeHtml(c.label)}</button>`
}
