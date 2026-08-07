import { escapeHtml, escapeAttr } from '../lib/escape.js'

export interface TableColumn {
  key: string
  label: string
  format?: 'text' | 'date' | 'number' | 'badge'
}

export interface TableRowAction {
  type: 'button'
  label: string
  variant?: string
  action: { tool: string; args?: Record<string, unknown>; argsFromRow?: string[] }
  confirm?: string
}

export interface TableSchema {
  type: 'table'
  columns: TableColumn[]
  rows: Record<string, unknown>[]
  rowActions?: TableRowAction[]
  emptyMessage?: string
}

export function renderTable(c: TableSchema): string {
  let html = '<table><thead><tr>'
  for (const col of c.columns) {
    html += `<th>${escapeHtml(col.label)}</th>`
  }
  if (c.rowActions?.length) html += '<th style="text-align:right">Actions</th>'
  html += '</tr></thead><tbody>'

  if (!c.rows?.length) {
    const colSpan = c.columns.length + (c.rowActions?.length ? 1 : 0)
    html += `<tr class="empty-row"><td colspan="${colSpan}">${escapeHtml(c.emptyMessage || 'No data')}</td></tr>`
  } else {
    for (const row of c.rows) {
      html += '<tr>'
      for (const col of c.columns) {
        const val = row[col.key] ?? '\u2014'
        if (col.format === 'badge') {
          html += `<td><span class="badge">${escapeHtml(String(val))}</span></td>`
        } else {
          html += `<td>${escapeHtml(String(val))}</td>`
        }
      }
      if (c.rowActions?.length) {
        html += '<td style="text-align:right">'
        for (const action of c.rowActions) {
          const merged = { ...action.action, _row: row }
          const cls = 'btn-' + (action.variant || 'default')
          const actionJson = escapeAttr(JSON.stringify(merged))
          const confirmAttr = action.confirm ? ` data-confirm="${escapeAttr(action.confirm)}"` : ''
          html += `<button class="${cls}" style="margin-left:4px" data-action='${actionJson}'${confirmAttr}>${escapeHtml(action.label)}</button>`
        }
        html += '</td>'
      }
      html += '</tr>'
    }
  }
  html += '</tbody></table>'
  return html
}
