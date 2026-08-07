/**
 * Auto-generates a form HTML from a JSON Schema (tool inputSchema).
 * Used in form mode when the iframe needs to collect user input.
 *
 * The generated form uses data-submit-tool so actions.ts handles submission
 * via callServerTool — no extra wiring needed.
 */

import { escapeHtml, escapeAttr } from './escape.js'

interface JsonSchemaProperty {
  type?: string
  description?: string
  enum?: string[]
  default?: unknown
}

/**
 * Render a form from a JSON Schema object.
 * The form submits to the tool via data-submit-tool (handled by actions.ts).
 */
export function renderFormFromSchema(
  toolName: string,
  schema?: Record<string, unknown>,
): string {
  const properties = (schema?.properties ?? {}) as Record<string, JsonSchemaProperty>
  const required = (schema?.required ?? []) as string[]

  if (Object.keys(properties).length === 0) {
    // No properties — render a simple confirm button
    return `<form class="card container" data-submit-tool="${escapeAttr(toolName)}">
      <p style="font-size:13px;color:var(--text-muted,#888);margin-bottom:12px">This action has no required input.</p>
      <button type="submit" class="btn-default">Confirm</button>
    </form>`
  }

  let html = `<form class="card container" data-submit-tool="${escapeAttr(toolName)}">`

  for (const [name, prop] of Object.entries(properties)) {
    const isRequired = required.includes(name)
    const label = formatLabel(name)
    const placeholder = prop.description ?? ''

    html += '<div class="form-group">'
    html += `<label class="form-label">${escapeHtml(label)}${isRequired ? ' <span class="required">*</span>' : ''}</label>`

    if (prop.enum && prop.enum.length > 0) {
      html += `<select name="${escapeAttr(name)}"${isRequired ? ' required' : ''}>`
      html += `<option value="" disabled selected>${escapeHtml(placeholder || 'Select...')}</option>`
      for (const val of prop.enum) {
        html += `<option value="${escapeAttr(val)}">${escapeHtml(val)}</option>`
      }
      html += '</select>'
    } else if (prop.type === 'boolean') {
      html += `<label style="display:flex;align-items:center;gap:8px;font-size:13px"><input type="checkbox" name="${escapeAttr(name)}"${prop.default ? ' checked' : ''}> ${escapeHtml(placeholder || label)}</label>`
    } else if (prop.type === 'number' || prop.type === 'integer') {
      html += `<input type="number" name="${escapeAttr(name)}" placeholder="${escapeAttr(placeholder)}" value="${escapeAttr(String(prop.default ?? ''))}"${isRequired ? ' required' : ''}>`
    } else {
      // Default to text input; use textarea for long descriptions
      const isLong = placeholder.length > 80
      if (isLong) {
        html += `<textarea name="${escapeAttr(name)}" placeholder="${escapeAttr(placeholder)}"${isRequired ? ' required' : ''}>${escapeHtml(String(prop.default ?? ''))}</textarea>`
      } else {
        html += `<input type="text" name="${escapeAttr(name)}" placeholder="${escapeAttr(placeholder)}" value="${escapeAttr(String(prop.default ?? ''))}"${isRequired ? ' required' : ''}>`
      }
    }

    html += '</div>'
  }

  html += `<button type="submit" class="btn-default">Submit</button>`
  html += '</form>'
  return html
}

/** Convert snake_case/camelCase field name to a human-readable label. */
function formatLabel(name: string): string {
  return name
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]/g, ' ')
    .replace(/^\w/, (c) => c.toUpperCase())
}
