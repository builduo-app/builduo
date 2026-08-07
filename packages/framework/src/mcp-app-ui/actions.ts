/**
 * DOM event binding for interactive actions (button clicks, form submissions).
 * Wires up data-action buttons and data-submit-tool forms to the App shim.
 */

import type { App } from './lib/app-shim.js'

export function bindActions(el: HTMLElement, app: App): void {
  // Button click → tool call
  el.querySelectorAll<HTMLButtonElement>('button[data-action]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.preventDefault()
      const action = JSON.parse(btn.dataset.action!)
      if (btn.dataset.confirm && !confirm(btn.dataset.confirm)) return

      btn.disabled = true
      const originalLabel = btn.textContent
      btn.innerHTML = '<span class="loading"></span> ' + originalLabel

      try {
        const args: Record<string, unknown> = { ...(action.args || {}) }
        if (action.argsFromRow && action._row) {
          for (const k of action.argsFromRow) args[k] = action._row[k]
        }
        await app.callServerTool({ name: action.tool, arguments: args })
      } catch (err: any) {
        alert('Action failed: ' + err.message)
      } finally {
        btn.disabled = false
        btn.textContent = originalLabel
      }
    })
  })

  // Form submit → tool call
  el.querySelectorAll<HTMLFormElement>('form[data-submit-tool]').forEach((form) => {
    form.addEventListener('submit', async (e) => {
      e.preventDefault()
      const tool = form.dataset.submitTool!
      const formData = new FormData(form)
      const args: Record<string, unknown> = {}
      for (const [k, v] of formData.entries()) {
        // Skip empty strings — don't send unfilled optional fields
        if (typeof v === 'string' && v === '') continue
        args[k] = v
      }
      // Handle checkboxes (not in FormData when unchecked)
      form.querySelectorAll<HTMLInputElement>('input[type=checkbox]').forEach((cb) => {
        args[cb.name] = cb.checked
      })

      const btn = form.querySelector<HTMLButtonElement>('button[type=submit]')
      const originalLabel = btn?.textContent ?? 'Submit'
      if (btn) {
        btn.disabled = true
        btn.innerHTML = '<span class="loading"></span> Submitting...'
      }

      try {
        const result = await app.callServerTool({ name: tool, arguments: args })
        // If we got a result, feed it through ontoolresult to render the response UI
        if (app.ontoolresult) {
          app.ontoolresult(result as any)
        }
      } catch (err: any) {
        alert('Submit failed: ' + err.message)
        if (btn) {
          btn.disabled = false
          btn.textContent = originalLabel
        }
      }
    })
  })
}
