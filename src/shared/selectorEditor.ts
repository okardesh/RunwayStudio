export interface SelectorAttribute { name: string; value: string; enabled: boolean; required: boolean; }
export interface SelectorDescription { title: string; provider: 'msaa' | 'uia'; attributes: SelectorAttribute[]; }
const keys = ['name', 'controlType', 'automationId', 'className'];
const decode = (value: string) => new TextDecoder().decode(Uint8Array.from(atob(value), c => c.charCodeAt(0)));
const encode = (value: string) => btoa(Array.from(new TextEncoder().encode(value), c => String.fromCharCode(c)).join(''));
const xml = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#13;').replace(/\n/g, '&#10;').replace(/\t/g, '&#9;');

export function describeSelector(selector: string): SelectorDescription {
  if (!selector.startsWith('window:')) throw Error('Use a desktop window selector or indicate an element.');
  const separator = selector.indexOf(' > ');
  const title = selector.slice(7, separator < 0 ? undefined : separator);
  const tail = separator < 0 ? '' : selector.slice(separator + 3);
  if (tail.startsWith('msaa:')) {
    const data = JSON.parse(decode(tail.slice(5)));
    if (Object.keys(data).some(key => !['name', 'controlType', 'nameMatch'].includes(key))) throw Error('This selector has additional attributes; edit its original text.');
    if (typeof data.name !== 'string' || typeof data.controlType !== 'string') throw Error('Invalid accessible selector.');
    return { title, provider: 'msaa', attributes: ['name', 'controlType', 'nameMatch'].map(name => ({ name, value: data[name] ?? 'IgnoreUnreadCount', enabled: name !== 'nameMatch' || data.nameMatch !== undefined, required: name !== 'nameMatch' })) };
  }
  const values = new Map<string, string>();
  for (const condition of tail ? tail.split(',') : []) {
    const colon = condition.indexOf(':'); const name = condition.slice(0, colon).trim();
    if (colon < 1 || !keys.includes(name) || values.has(name)) throw Error('This selector uses an unsupported structure; edit its original text.');
    values.set(name, condition.slice(colon + 1).trim());
  }
  return { title, provider: 'uia', attributes: keys.map(name => ({ name, value: values.get(name) ?? '', enabled: values.has(name), required: false })) };
}
export function selectorXml(description: SelectorDescription) {
  const attributes = description.attributes.filter(a => a.enabled).map(a => `${a.name}="${xml(a.value)}"`).join(' ');
  return `<wnd title="${xml(description.title)}" />\n<ctrl provider="${description.provider}"${attributes ? ' ' + attributes : ''} />`;
}
export function compileSelector(text: string): string {
  if (!text.trim().startsWith('<')) return text; // Preserve existing selector/expression syntax.
  const document = new DOMParser().parseFromString(`<selector>${text}</selector>`, 'application/xml');
  const elements = Array.from(document.documentElement.children);
  if (document.querySelector('parsererror') || elements.length !== 2 || elements[0].tagName !== 'wnd' || elements[1].tagName !== 'ctrl' || elements.some(e => e.children.length || e.textContent?.trim())) throw Error('Use one <wnd /> and one <ctrl /> element.');
  const [wnd, ctrl] = elements;
  if (Array.from(wnd.attributes).some(a => a.name !== 'title') || !wnd.getAttribute('title')?.trim()) throw Error('A window title is required.');
  const title = wnd.getAttribute('title')!; const provider = ctrl.getAttribute('provider');
  const allowed = provider === 'msaa' ? ['name', 'controlType', 'nameMatch'] : keys;
  if (!['msaa', 'uia'].includes(provider ?? '') || Array.from(ctrl.attributes).some(a => a.name !== 'provider' && !allowed.includes(a.name))) throw Error('Unsupported provider or selector attribute.');
  const values: Record<string, string> = {};
  for (const name of allowed) if (ctrl.hasAttribute(name)) values[name] = ctrl.getAttribute(name)!;
  if (values.controlType !== undefined && !/^[A-Za-z][A-Za-z0-9]*$/.test(values.controlType)) throw Error('Enter a valid control type.');
  if (provider === 'msaa') {
    if (!values.name || !values.controlType) throw Error('MSAA requires name and controlType.');
    if (values.nameMatch && !['Exact', 'IgnoreUnreadCount'].includes(values.nameMatch)) throw Error('Choose Exact or IgnoreUnreadCount for nameMatch.');
    return `window:${title} > msaa:${encode(JSON.stringify(values))}`;
  }
  if (/[>\r\n]/.test(title) || Object.values(values).some(v => !v.trim() || /[,>\r\n]/.test(v))) throw Error('UI Automation selector values cannot contain commas, > or line breaks.');
  const conditions = Object.entries(values).map(([name, value]) => `${name}:${value}`).join(',');
  return `window:${title}${conditions ? ' > ' + conditions : ''}`;
}

export function readableSelector(selector: string) {
  try { return selectorXml(describeSelector(selector)); } catch { return selector; }
}
