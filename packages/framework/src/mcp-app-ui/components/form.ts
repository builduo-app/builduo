import { escapeHtml, escapeAttr } from '../lib/escape.js'

export interface FormField {
  name: string
  label: string
  type: 'text' | 'number' | 'email' | 'select' | 'textarea' | 'checkbox'
  placeholder?: string
  required?: boolean
  options?: { label: string; value: string }[]
  defaultValue?: unknown
}

export interface FormSchema {
  type: 'form'
  fields: FormField[]
  action: { submitTool: string }
  submitLabel?: string
}

export function renderForm(c: FormSchema): string {
  const formId = 'form-' + Math.random().toString(36).slice(2, 8)
  let html = `<form id="${formId}" class="card container" data-submit-tool="${escapeAttr(c.action.submitTool)}">`

  for (const field of c.fields) {
    html += '<div class="form-group">'
    html += `<label class="form-label">${escapeHtml(field.label)}${field.required ? ' <span class="required">*</span>' : ''}</label>`

    switch (field.type) {
      case 'textarea':
        html += `<textarea name="${escapeAttr(field.name)}" placeholder="${escapeAttr(field.placeholder || '')}"${field.required ? ' required' : ''}>${escapeHtml(String(field.defaultValue || ''))}</textarea>`
        break
      case 'select':
        html += `<select name="${escapeAttr(field.name)}"${field.required ? ' required' : ''}>`
        html += `<option value="" disabled selected>${escapeHtml(field.placeholder || 'Select...')}</option>`
        for (const opt of field.options || []) {
          html += `<option value="${escapeAttr(opt.value)}">${escapeHtml(opt.label)}</option>`
        }
        html += '</select>'
        break
      case 'checkbox':
        html += `<label style="display:flex;align-items:center;gap:8px;font-size:13px"><input type="checkbox" name="${escapeAttr(field.name)}"${field.defaultValue ? ' checked' : ''}> ${escapeHtml(field.placeholder || field.label)}</label>`
        break
      default:
        html += `<input type="${field.type || 'text'}" name="${escapeAttr(field.name)}" placeholder="${escapeAttr(field.placeholder || '')}" value="${escapeAttr(String(field.defaultValue || ''))}"${field.required ? ' required' : ''}>`
    }
    html += '</div>'
  }

  html += `<button type="submit" class="btn-default">${escapeHtml(c.submitLabel || 'Submit')}</button>`
  html += '</form>'
  return html
}
