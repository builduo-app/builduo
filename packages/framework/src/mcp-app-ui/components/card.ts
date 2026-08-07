import { escapeHtml } from '../lib/escape.js'
import { renderSchema } from '../renderer.js'

export interface CardSchema {
  type: 'card'
  title?: string
  description?: string
  children?: any[]
}

export function renderCard(c: CardSchema, data: unknown): string {
  let html = '<div class="card">'
  if (c.title) html += `<div class="card-title">${escapeHtml(c.title)}</div>`
  if (c.description) html += `<div class="card-desc">${escapeHtml(c.description)}</div>`
  if (c.children?.length) html += renderSchema(c.children, data)
  html += '</div>'
  return html
}
