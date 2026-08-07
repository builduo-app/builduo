/**
 * MCP App UI Runtime — entry point bundled into the single-file HTML.
 *
 * Connects to the host via postMessage, receives tool results,
 * renders UiSchema as DOM, and binds interactive actions.
 */

import './styles.css'
import { App } from './lib/app-shim.js'
import { renderSchema } from './renderer.js'
import { bindActions } from './actions.js'
import { escapeHtml } from './lib/escape.js'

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

app.connect()
