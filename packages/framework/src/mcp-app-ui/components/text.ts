import { escapeHtml } from '../lib/escape.js'

export interface TextSchema {
  type: 'text'
  content: string
  variant?: 'default' | 'muted' | 'success' | 'warning' | 'error'
}

const variantClasses: Record<string, string> = {
  muted: 'text-muted',
  success: 'text-success',
  warning: 'text-warning',
  error: 'text-error',
}

export function renderText(c: TextSchema): string {
  const cls = variantClasses[c.variant ?? ''] ?? ''
  return `<p class="${cls}">${escapeHtml(c.content)}</p>`
}
