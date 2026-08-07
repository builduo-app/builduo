/**
 * UiSchema → HTML renderer.
 *
 * Each component type is handled by its own module in ./components/.
 * This file is the orchestrator that dispatches to the right renderer.
 */

import { renderText } from './components/text.js'
import { renderButton } from './components/button.js'
import { renderCard } from './components/card.js'
import { renderTable } from './components/table.js'
import { renderForm } from './components/form.js'
import { renderContainer } from './components/container.js'

export function renderSchema(components: any[], data: unknown): string {
  return components.map((c) => renderComponent(c, data)).join('')
}

export function renderComponent(c: any, data: unknown): string {
  switch (c.type) {
    case 'text':
      return renderText(c)
    case 'button':
      return renderButton(c)
    case 'card':
      return renderCard(c, data)
    case 'table':
      return renderTable(c)
    case 'form':
      return renderForm(c)
    case 'container':
      return renderContainer(c, data)
    default:
      return ''
  }
}
