/**
 * MCP App UI Runtime — entry point bundled into the single-file HTML.
 *
 * Connects to the host via postMessage, receives tool results,
 * renders UiSchema as DOM, and binds interactive actions.
 *
 * Supports two modes:
 * - Result mode: receives tool result, renders UI schema or raw JSON.
 * - Form mode: receives tool name + input schema, auto-generates a form
 *   that submits back via callServerTool.
 */

import './styles.css'
import { App } from './lib/app-shim.js'
import { renderSchema } from './renderer.js'
import { bindActions } from './actions.js'
import { escapeHtml } from './lib/escape.js'
import { renderFormFromSchema } from './lib/form-from-schema.js'

const app = new App({ name: 'mcp-app', version: '1.0.0' })
const root = document.getElementById('app')!

app.ontoolresult = (result) => {
  root.className = ''

  // The tool result content is an array of {type, text} — parse the text as JSON
  let data: any = result
  if (result?.content) {
    const textPart = result.content.find((c) => c.type === 'text')
    if (textPart) {
      try { data = JSON.parse(textPart.text) } catch { /* use raw */ }
    }
  }

  // Custom HTML takes priority — full escape hatch for custom UI
  if (data?.customHtml) {
    root.innerHTML = data.customHtml
    bindActions(root, app)
    return
  }

  // Extract ui schema from the data
  const ui = data?.ui
  const resultData = data?.result ?? data

  if (ui) {
    const components = Array.isArray(ui) ? ui : [ui]
    root.innerHTML = renderSchema(components, resultData)
    bindActions(root, app)
  } else {
    root.innerHTML = `<pre style="font-size:12px;white-space:pre-wrap">${escapeHtml(JSON.stringify(resultData, null, 2))}</pre>`
  }
}

app.onformmode = (info) => {
  root.className = ''

  // Custom HTML for form mode — service can provide its own form UI
  if (info.customHtml) {
    root.innerHTML = info.customHtml
    bindActions(root, app)
    return
  }

  root.innerHTML = renderFormFromSchema(info.toolName, info.inputSchema)
  bindActions(root, app)
}

app.connect()
