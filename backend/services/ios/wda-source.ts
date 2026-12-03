import type { DOMNode, Selector } from '../../../shared/types/automation';

export interface XmlNode {
  tag: string;
  attrs: Record<string, string>;
  children: XmlNode[];
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith('#x')) return safeFromCodePoint(parseInt(body.slice(2), 16), whole);
    if (body.startsWith('#')) return safeFromCodePoint(parseInt(body.slice(1), 10), whole);
    return ENTITIES[body] ?? whole;
  });
}

function safeFromCodePoint(cp: number, fallback: string): string {
  try { return String.fromCodePoint(cp); } catch { return fallback; }
}

const TAG = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
const ATTR = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

/**
 * Minimal XML reader for WebDriverAgent's `/source` output: elements and
 * attributes only (text nodes are ignored), which is all WDA emits.
 */
export function parseXml(text: string): XmlNode {
  const root: XmlNode = { tag: '#document', attrs: {}, children: [] };
  const stack: XmlNode[] = [root];
  TAG.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TAG.exec(text)) !== null) {
    const [, closing, name, attrText, selfClosing] = m;
    if (name === undefined) continue; // comment / prolog / doctype

    if (closing) {
      if (stack.length > 1 && stack[stack.length - 1].tag === name) stack.pop();
      continue;
    }

    const attrs: Record<string, string> = {};
    ATTR.lastIndex = 0;
    let a: RegExpExecArray | null;
    while ((a = ATTR.exec(attrText ?? '')) !== null) {
      attrs[a[1]] = decodeEntities(a[2] ?? a[3] ?? '');
    }
    const node: XmlNode = { tag: name, attrs, children: [] };
    stack[stack.length - 1].children.push(node);
    if (!selfClosing) stack.push(node);
  }
  if (root.children.length === 0) throw new Error('No elements found in WebDriverAgent source');
  return root.children[0];
}

/**
 * Map a WDA XML hierarchy onto DarkRide's Android-shaped DOMNode:
 * type → className, value|label|name → text, name → resourceId (the
 * accessibility identifier), label → description, x/y/width/height → bounds,
 * accessible → clickable.
 *
 * Known limit: WDA reports a text field's placeholder as its `value`, so an
 * empty field with a placeholder reads as non-empty text.
 */
export function wdaXmlToDomNode(xml: string): DOMNode {
  return convert(parseXml(xml));
}

function convert(el: XmlNode): DOMNode {
  const a = el.attrs;
  const x = Number(a.x ?? '0');
  const y = Number(a.y ?? '0');
  const w = Number(a.width ?? '0');
  const h = Number(a.height ?? '0');
  const finite = [x, y, w, h].every(Number.isFinite);
  return {
    className: a.type ?? el.tag,
    text: a.value || a.label || a.name || '',
    resourceId: a.name ?? '',
    description: a.label ?? '',
    bounds: finite ? [Math.round(x), Math.round(y), Math.round(x + w), Math.round(y + h)] : [0, 0, 0, 0],
    clickable: (a.accessible ?? 'false').toLowerCase() === 'true',
    enabled: (a.enabled ?? 'true').toLowerCase() === 'true',
    children: el.children.map(convert),
  };
}

// ---- Selector → WDA locator ------------------------------------------------

/** Escape a value for use inside a single-quoted NSPredicate string literal. */
function escapeLiteral(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * Build an NSPredicate from a cross-platform Selector.
 * text* → label OR value; resourceId → name (accessibility identifier);
 * className → type; description* → label; clickable → accessible.
 */
export function buildPredicate(selector: Selector): string | null {
  const clauses: string[] = [];
  const text = (op: string, v: string) => `(label ${op} '${escapeLiteral(v)}' OR value ${op} '${escapeLiteral(v)}')`;
  const field = (name: string, op: string, v: string) => `${name} ${op} '${escapeLiteral(v)}'`;

  if (selector.text !== undefined) clauses.push(text('==', selector.text));
  if (selector.textContains !== undefined) clauses.push(text('CONTAINS', selector.textContains));
  if (selector.textStartsWith !== undefined) clauses.push(text('BEGINSWITH', selector.textStartsWith));
  if (selector.textMatches !== undefined) clauses.push(text('MATCHES', selector.textMatches));
  if (selector.resourceId !== undefined) clauses.push(field('name', '==', selector.resourceId));
  if (selector.resourceIdMatches !== undefined) clauses.push(field('name', 'MATCHES', selector.resourceIdMatches));
  if (selector.className !== undefined) clauses.push(field('type', '==', selector.className));
  if (selector.classNameMatches !== undefined) clauses.push(field('type', 'MATCHES', selector.classNameMatches));
  if (selector.description !== undefined) clauses.push(field('label', '==', selector.description));
  if (selector.descriptionContains !== undefined) clauses.push(field('label', 'CONTAINS', selector.descriptionContains));
  if (selector.descriptionMatches !== undefined) clauses.push(field('label', 'MATCHES', selector.descriptionMatches));
  if (selector.clickable !== undefined) clauses.push(`accessible == ${selector.clickable ? 'true' : 'false'}`);
  if (selector.enabled !== undefined) clauses.push(`enabled == ${selector.enabled ? 'true' : 'false'}`);

  return clauses.length > 0 ? clauses.join(' AND ') : null;
}

export interface WdaLocator {
  using: string;
  value: string;
}

/**
 * Pick the cheapest WDA strategy for a selector: a lone resourceId is an
 * accessibility-id lookup, a lone className a class chain, anything else an
 * NSPredicate. Returns null for an empty selector.
 */
export function bestLocator(selector: Selector): WdaLocator | null {
  const keys = Object.keys(selector).filter((k) => (selector as Record<string, unknown>)[k] !== undefined);
  if (keys.length === 1 && keys[0] === 'resourceId') return { using: 'accessibility id', value: selector.resourceId! };
  if (keys.length === 1 && keys[0] === 'className') return { using: 'class chain', value: `**/${selector.className}` };
  const predicate = buildPredicate(selector);
  return predicate ? { using: '-ios predicate string', value: predicate } : null;
}
