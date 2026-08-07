import { renderSchema } from '../renderer.js'

export interface ContainerSchema {
  type: 'container'
  direction?: 'row' | 'column'
  children?: any[]
}

export function renderContainer(c: ContainerSchema, data: unknown): string {
  const cls = c.direction === 'row' ? 'row' : 'container'
  let html = `<div class="${cls}">`
  if (c.children?.length) html += renderSchema(c.children, data)
  html += '</div>'
  return html
}
