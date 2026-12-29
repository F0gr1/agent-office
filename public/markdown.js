import { marked } from 'marked';

// Only create known DOM nodes. References are inert by default. The project
// reader can replace them with buttons that select a source inside the reader.
function element(tag, value) {
  const el = document.createElement(tag);
  if (value != null) el.textContent = value;
  return el;
}
function render(parent, tokens, reference) {
  for (const t of tokens) {
    const children = (tag, items = t.tokens) => {
      const el = element(tag);
      if (items) render(el, items, reference);
      else el.textContent = t.text;
      parent.append(el);
      return el;
    };
    switch (t.type) {
      case 'space':
        break;
      case 'heading':
        children('h' + Math.min(t.depth + 1, 6));
        break;
      case 'paragraph':
        children('p');
        break;
      case 'strong':
      case 'em':
      case 'del':
      case 'blockquote':
        children(t.type);
        break;
      case 'br':
      case 'hr':
        parent.append(element(t.type));
        break;
      case 'text':
        if (t.tokens) render(parent, t.tokens, reference);
        else parent.append(reference?.(t) ?? t.text);
        break;
      case 'escape':
        parent.append(t.text);
        break;
      case 'codespan':
        parent.append(reference?.(t) ?? element('code', t.text));
        break;
      case 'code': {
        const pre = element('pre');
        pre.append(element('code', t.text));
        parent.append(pre);
        break;
      }
      case 'list': {
        const list = element(t.ordered ? 'ol' : 'ul');
        if (t.ordered) list.start = t.start;
        for (const item of t.items) {
          const li = element('li');
          render(li, item.tokens, reference);
          list.append(li);
        }
        parent.append(list);
        break;
      }
      case 'checkbox':
        parent.append(t.checked ? '☑ ' : '☐ ');
        break;
      case 'table': {
        const wrap = element('div');
        wrap.className = 'md-scroll';
        const table = element('table');
        for (const [section, rows, tag] of [
          ['thead', [t.header], 'th'],
          ['tbody', t.rows, 'td'],
        ]) {
          const group = element(section);
          for (const row of rows) {
            const tr = element('tr');
            for (const cell of row) {
              const td = element(tag);
              render(td, cell.tokens, reference);
              tr.append(td);
            }
            group.append(tr);
          }
          table.append(group);
        }
        wrap.append(table);
        parent.append(wrap);
        break;
      }
      case 'link':
      case 'image': {
        const button = reference?.(t);
        if (button) {
          parent.append(button);
          break;
        }
        const label = children('span');
        label.className = 'md-reference';
        if (t.href !== t.text) label.append(' （' + t.href + '）');
        break;
      }
      default:
        parent.append(t.raw || '');
    }
  }
}
export function markdown(value, { reference } = {}) {
  const source = String(value ?? '');
  const box = element('div');
  box.className = 'office-md';
  if (!source) return box;
  const raw = () => {
    const pre = element('pre', source);
    pre.className = 'md-original';
    return pre;
  };
  if (source.length > 250000) {
    box.append(raw());
    return box;
  }
  const body = element('div');
  try {
    render(body, marked.lexer(source, { gfm: true, breaks: true }), reference);
  } catch {
    box.append(raw());
    return box;
  }
  box.append(body);
  if (
    body.querySelector('h2,h3,h4,h5,h6,ul,ol,table,code,strong,em,blockquote,del,hr,.md-reference')
  ) {
    const original = element('details');
    original.className = 'md-source';
    original.append(element('summary', 'Markdown原文'));
    original.ontoggle = () => {
      if (original.open && original.childElementCount === 1) original.append(raw());
    };
    box.append(original);
  }
  return box;
}
