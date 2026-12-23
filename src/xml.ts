/**
 * A small XML reader for the QuakeML the earliest-solutions collector reads (src/first-solutions.ts). The project has
 * no XML dependency and the adapters in custom.ts read RSS items with plain scans (src/scan.ts); QuakeML nests origins,
 * magnitudes and creationInfo blocks inside events, so this builds a tree instead. It handles what FDSN event services
 * send: the XML declaration, comments, CDATA, a DOCTYPE, attributes, self-closing tags and the predefined and numeric
 * entities. Namespace prefixes are dropped from element names (`q:quakeml` is `quakeml`). It is not a validating parser.
 * It reads in time that grows with the length of the document, and holds a document to XML_LIMITS.
 */
export interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e] ?? m;
  });
}

const localName = (qname: string): string => {
  const i = qname.indexOf(':');
  return i >= 0 ? qname.slice(i + 1) : qname;
};

/** The most one document may hold: the characters of a tag, the attributes of one, elements inside one another, and
 *  elements in all. */
export const XML_LIMITS = { tagChars: 64 * 1024, attrs: 256, depth: 64, nodes: 500_000 } as const;

const SPACES = /\s*/y;
const NAME = /[^\s=]*/y;

/** The quoted attributes in the text of a start tag after its name, read once from left to right. A name without a
 *  value and a value without quotes are passed over; a quote that is not closed ends the reading. */
function parseAttrs(s: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  let i = 0;
  let count = 0;
  const skip = (run: RegExp): void => {
    run.lastIndex = i;
    run.exec(s);
    i = run.lastIndex;
  };
  while (i < s.length) {
    skip(SPACES);
    const from = i;
    skip(NAME);
    if (i === from) {
      i++; // a "=" with no name before it
      continue;
    }
    const name = s.slice(from, i);
    skip(SPACES);
    if (s[i] !== '=') continue;
    i++;
    skip(SPACES);
    const quote = s[i];
    if (quote !== '"' && quote !== "'") continue;
    const end = s.indexOf(quote, i + 1);
    if (end < 0) break;
    if (++count > XML_LIMITS.attrs) throw new Error(`xml: a tag with over ${XML_LIMITS.attrs} attributes`);
    attrs[localName(name)] = decodeEntities(s.slice(i + 1, end));
    i = end + 1;
  }
  return attrs;
}

const tagTooLong = (): Error => new Error(`xml: a tag over ${XML_LIMITS.tagChars} characters`);

/** Parse a document into its root element. Throws on a document that is not well-formed enough to build a tree, or that
 *  is over XML_LIMITS. */
export function parseXml(src: string): XmlNode {
  const root: XmlNode = { name: '#document', attrs: {}, children: [], text: '' };
  const stack: XmlNode[] = [root];
  let i = 0;
  let nodes = 0;
  const n = src.length;
  while (i < n) {
    const lt = src.indexOf('<', i);
    const textEnd = lt < 0 ? n : lt;
    if (textEnd > i) stack[stack.length - 1]!.text += decodeEntities(src.slice(i, textEnd));
    if (lt < 0) break;
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      if (end < 0) throw new Error('xml: unterminated comment');
      i = end + 3;
    } else if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9);
      if (end < 0) throw new Error('xml: unterminated CDATA');
      stack[stack.length - 1]!.text += src.slice(lt + 9, end);
      i = end + 3;
    } else if (src.startsWith('<?', lt)) {
      const end = src.indexOf('?>', lt + 2);
      if (end < 0) throw new Error('xml: unterminated processing instruction');
      i = end + 2;
    } else if (src.startsWith('<!', lt)) {
      const end = src.indexOf('>', lt + 2);
      if (end < 0) throw new Error('xml: unterminated declaration');
      i = end + 1;
    } else if (src[lt + 1] === '/') {
      const end = src.indexOf('>', lt + 2);
      if (end < 0) throw new Error('xml: unterminated end tag');
      if (end - lt >= XML_LIMITS.tagChars) throw tagTooLong();
      const name = localName(src.slice(lt + 2, end).trim());
      const top = stack.pop();
      if (!top || top === root || top.name !== name) throw new Error(`xml: unexpected </${name}>`);
      i = end + 1;
    } else {
      // A start tag: find its end outside quoted attribute values.
      let j = lt + 1;
      let quote: string | null = null;
      for (; j < n; j++) {
        if (j - lt >= XML_LIMITS.tagChars) throw tagTooLong();
        const c = src[j]!;
        if (quote) {
          if (c === quote) quote = null;
        } else if (c === '"' || c === "'") quote = c;
        else if (c === '>') break;
      }
      if (j >= n) throw new Error('xml: unterminated start tag');
      let body = src.slice(lt + 1, j);
      const selfClosing = body.endsWith('/');
      if (selfClosing) body = body.slice(0, -1);
      const m = /^([^\s/>]+)/.exec(body);
      if (!m) throw new Error('xml: empty tag');
      // The stack holds the document and the open elements, so its length is this element's depth.
      if (stack.length > XML_LIMITS.depth) throw new Error(`xml: elements over ${XML_LIMITS.depth} deep`);
      if (++nodes > XML_LIMITS.nodes) throw new Error(`xml: over ${XML_LIMITS.nodes} elements`);
      const node: XmlNode = { name: localName(m[1]!), attrs: parseAttrs(body.slice(m[1]!.length)), children: [], text: '' };
      stack[stack.length - 1]!.children.push(node);
      if (!selfClosing) stack.push(node);
      i = j + 1;
    }
  }
  if (stack.length !== 1) throw new Error(`xml: unclosed <${stack[stack.length - 1]!.name}>`);
  const top = root.children[0];
  if (!top) throw new Error('xml: no root element');
  return top;
}

/** The first child element of that (local) name. */
export const child = (node: XmlNode | undefined, name: string): XmlNode | undefined => node?.children.find((c) => c.name === name);

/** Every child element of that (local) name. */
export const childrenNamed = (node: XmlNode | undefined, name: string): XmlNode[] => node?.children.filter((c) => c.name === name) ?? [];

/** The trimmed text at a path of child names (`textAt(origin, 'time', 'value')`), or null when absent or empty. */
export function textAt(node: XmlNode | undefined, ...path: string[]): string | null {
  let cur = node;
  for (const p of path) cur = child(cur, p);
  const t = cur?.text.trim();
  return t ? t : null;
}

/** Every element of that (local) name anywhere below `node`, in document order. */
export function descendants(node: XmlNode, name: string, out: XmlNode[] = []): XmlNode[] {
  for (const c of node.children) {
    if (c.name === name) out.push(c);
    descendants(c, name, out);
  }
  return out;
}
