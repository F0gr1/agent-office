import { parse } from 'parse5';
import { parsers } from 'prettier/plugins/acorn';

const tags = new Set(
  (
    'header footer nav main section article aside div span p h1 h2 h3 h4 h5 h6 ' +
    'ul ol li em strong b i code pre blockquote figure figcaption br hr small details summary ' +
    'table thead tbody tr th td label select option img video'
  ).split(' '),
);
const ignore = new Set(
  'head style link meta title base script iframe object embed template noscript audio'.split(' '),
);

function chapters(value) {
  if (
    Array.isArray(value) &&
    value.length <= 100 &&
    value.every(
      (row) =>
        Array.isArray(row) &&
        row.length === 2 &&
        Number.isFinite(row[0]) &&
        row[0] >= 0 &&
        typeof row[1] === 'string' &&
        row[1].length <= 200,
    )
  )
    return value;
}

function target(node) {
  if (
    node?.type === 'CallExpression' &&
    node.callee.name === 'byId' &&
    node.arguments.length === 1 &&
    typeof node.arguments[0].value === 'string'
  )
    return node.arguments[0].value;
}

// Translate a small, side-effect-free subset of older select demos into
// lookup rows. Nothing from the source becomes executable code or a selector.
function row(statements, values) {
  const vars = new Map(),
    changes = [];
  let remaining = 1000;
  function value(n) {
    if (--remaining < 0) throw Error();
    if (n.type === 'Literal' && ['string', 'boolean', 'number'].includes(typeof n.value))
      return n.value;
    if (n.type === 'Identifier' && vars.has(n.name)) return vars.get(n.name);
    if (n.type === 'ConditionalExpression')
      return value(n.test) ? value(n.consequent) : value(n.alternate);
    if (n.type === 'LogicalExpression' && n.operator === '||')
      return value(n.left) || value(n.right);
    if (n.type === 'BinaryExpression' && n.operator === '===')
      return value(n.left) === value(n.right);
    if (n.type === 'UnaryExpression' && n.operator === '!') return !value(n.argument);
    if (n.type === 'CallExpression' && n.callee.name === 'Boolean')
      return Boolean(value(n.arguments[0]));
    if (n.type === 'MemberExpression') {
      const id = target(n.object);
      if (n.property.name === 'value' && values.has(id)) return values.get(id);
      if (n.computed && n.object.type === 'ObjectExpression') {
        const key = value(n.property);
        const prop = n.object.properties.find(
          (p) => !p.computed && (p.key.name ?? p.key.value) === key,
        );
        return prop && value(prop.value);
      }
    }
    throw Error();
  }
  for (const statement of statements) {
    if (statement.type === 'VariableDeclaration' && statement.kind === 'const') {
      for (const d of statement.declarations) vars.set(d.id.name, value(d.init));
      continue;
    }
    const e = statement.expression;
    if (
      e?.type === 'AssignmentExpression' &&
      e.operator === '=' &&
      ['textContent', 'hidden'].includes(e.left.property?.name)
    ) {
      changes.push([target(e.left.object), e.left.property.name, value(e.right)]);
    } else if (
      e?.type === 'CallExpression' &&
      e.callee.property?.name === 'toggleAttribute' &&
      e.arguments[0]?.value === 'hidden'
    ) {
      changes.push([target(e.callee.object), 'hidden', !!value(e.arguments[1])]);
    } else if (
      e?.type === 'CallExpression' &&
      e.callee.property?.name === 'toggle' &&
      e.callee.object.property?.name === 'classList' &&
      e.arguments[0]?.value === 'sample'
    ) {
      changes.push([target(e.callee.object.object), 'sample', !!value(e.arguments[1])]);
    } else throw Error();
  }
  if (
    changes.some(([id, , v]) => !id || (typeof v === 'string' && v.length > 2048)) ||
    changes.length > 20
  )
    throw Error();
  return { when: Object.fromEntries(values), changes };
}

function legacy(script, inputs, steps) {
  if (!script || script.length > 32000) return;
  const { body } = parsers.acorn.parse(script);
  for (const decl of body.flatMap((s) => s.declarations || [])) {
    if (decl.id.name !== 'chapters' || decl.init?.type !== 'ObjectExpression') continue;
    for (const p of decl.init.properties) {
      const video = steps.get(String(p.key.value ?? p.key.name));
      if (video && p.value.type === 'ArrayExpression')
        video.chapters = chapters(
          p.value.elements.map((pair) => pair.elements?.map((item) => item.value)),
        );
    }
  }
  const listener = body.find((s) => s.expression?.left?.property?.name === 'onchange')?.expression;
  const fn =
    listener &&
    body.find((s) => s.type === 'FunctionDeclaration' && s.id.name === listener.right.name);
  if (!fn || !inputs.size || inputs.size > 12) return;
  let cases = [new Map()];
  for (const [id, options] of inputs) {
    if (
      !id ||
      id.length > 100 ||
      !options.length ||
      cases.length * options.length > 128 ||
      options.some((v) => v.length > 200)
    )
      return;
    cases = cases.flatMap((c) => options.map((v) => new Map(c).set(id, v)));
  }
  return cases.map((c) => row(fn.body.body, c));
}

function attribute(node, name) {
  return node.attrs.find((attr) => attr.name === name)?.value;
}

export function parseGuide(html, resource) {
  if (/<!ENTITY|<!DOCTYPE(?!\s+html\s*>)/i.test(html) || html.split('<', 12001).length > 12000)
    throw Error();
  const doc = parse(html).childNodes.find((n) => n.tagName === 'html');
  const body = doc.childNodes.find((n) => n.tagName === 'body');
  if (!body) throw Error();
  const head = doc.childNodes.find((n) => n.tagName === 'head');
  const scripts = head.childNodes.filter((n) => n.tagName === 'script');
  const inputs = new Map(),
    steps = new Map();
  let video,
    count = 0,
    media = 0,
    limited = false;
  function visit(n, depth, options) {
    if (++count > 8000 || depth > 64) throw Error();
    if (n.nodeName === '#text') return n.value;
    const tag = n.tagName;
    if (tag === 'script') scripts.push(n);
    if (!tag || ignore.has(tag)) return;
    const attr = (name) => attribute(n, name);
    const node = {
      tag: tags.has(tag) ? tag : 'div',
      id: attr('id') || undefined,
      hidden: attr('hidden') !== undefined,
    };
    if (tag === 'svg') return { ...node, tag: 'span', children: [attr('aria-label') || ''] };
    if (tag === 'a') {
      node.tag = 'span';
      const href = attr('href');
      if (href?.startsWith('#')) node.jump = href.slice(1);
      else node.asset = resource(href, 'link');
    }
    if (tag === 'select') {
      options = [];
      inputs.set(node.id, options);
    }
    if (tag === 'option') {
      node.value = attr('value') ?? n.childNodes.map((child) => child.value).join('');
      node.selected = attr('selected') !== undefined;
      options?.push(node.value);
    }
    if (attr('data-show')) {
      const when = JSON.parse(attr('data-show'));
      if (
        !when ||
        typeof when !== 'object' ||
        Array.isArray(when) ||
        !Object.keys(when).length ||
        !Object.values(when).every((v) => typeof v === 'string')
      )
        throw Error();
      node.when = when;
    }
    if (attr('aria-live') === 'polite') node.live = true;
    if (tag === 'img' || tag === 'video') {
      if (++media > 60) throw Error();
      node.label = attr('alt') || attr('aria-label') || '';
      if (tag === 'img') node.asset = resource(attr('src'), 'image');
      else {
        video = node;
        node.asset = resource(attr('src'), 'video');
        for (const child of n.childNodes) {
          if (child.tagName === 'source') node.asset ??= resource(attribute(child, 'src'), 'video');
        }
        if (attr('poster')) {
          node.poster = resource(attr('poster'), 'image');
          if (node.poster == null) limited = true;
        }
        if (attr('data-chapters')) {
          node.chapters = chapters(JSON.parse(attr('data-chapters')));
          if (!node.chapters) limited = true;
        }
      }
      if (node.asset == null) limited = true;
      return node;
    }
    if (video && attr('data-step') && attr('class')?.split(/\s+/).includes('chapters'))
      steps.set(attr('data-step'), video);
    node.children = [];
    for (const child of n.childNodes) {
      const item = visit(child, depth + 1, options);
      if (item !== undefined) node.children.push(item);
    }
    return node;
  }
  const root = visit(body, 0);
  let cases;
  if (scripts.length) {
    try {
      if (scripts.length === 1 && attribute(scripts[0], 'src') === undefined)
        cases = legacy(scripts[0].childNodes[0]?.value, inputs, steps);
    } catch {
      /* Unrecognized script: keep the static content only. */
    }
    if (!cases) limited = true;
  }
  return { root, cases, limited };
}
