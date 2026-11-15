export type AccessibleNameMatch = 'Exact' | 'IgnoreUnreadCount';
export interface ExplorerNode { id: string; parentId: string | null; name: string; controlType: string; automationId: string; className: string; protected: boolean; selector: string; }
export interface ExplorerSnapshot { nodes: ExplorerNode[]; truncated: boolean; provider: 'msaa' | 'uia'; }
// A display projection only: original nodes, IDs and selectors stay untouched.
export function explorerTreeView(nodes: ExplorerNode[], simplified: boolean, selectedId = '') {
  const byId = new Map(nodes.map(node => [node.id, node]));
  const retained = new Set(nodes.filter(node => !simplified || node.parentId === null || node.id === selectedId || node.protected || node.name.trim() || node.automationId.trim() || node.className.trim() || !['Pane', 'Group'].includes(node.controlType)).map(node => node.id));
  return nodes.filter(node => retained.has(node.id)).map(node => {
    let parentId = node.parentId;
    const seen = new Set([node.id]);
    while (parentId !== null && !retained.has(parentId) && !seen.has(parentId)) {
      seen.add(parentId); parentId = byId.get(parentId)?.parentId ?? null;
    }
    return { node, parentId: parentId !== null && retained.has(parentId) && !seen.has(parentId) ? parentId : null };
  });
}
export function explorerSelectorContext(selector: string, application = '') {
  const parts = selector.split(/\s+>\s+/);
  const title = parts[0]?.startsWith('window:') ? parts[0].slice(7).trim() : application;
  const condition = parts.slice(1).join(' > ');
  const provider = condition.startsWith('msaa:') ? 'msaa' as const : 'uia' as const;
  const matches = (node: ExplorerNode) => {
    if (node.protected) return false;
    if (!condition) return node.parentId === null;
    if (provider === 'msaa') {
      try {
        const target = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(condition.slice(5)), c => c.charCodeAt(0))));
        return node.controlType === target.controlType && (target.nameMatch === 'Exact' ? node.name === target.name : stableAccessibleName(node.name) === stableAccessibleName(target.name));
      } catch { return false; }
    }
    return condition.split(',').every(part => {
      const colon = part.indexOf(':');
      const key = part.slice(0, colon).trim(), value = part.slice(colon + 1).trim();
      return ['name', 'controlType', 'automationId', 'className'].includes(key) && node[key as 'name'] === value;
    });
  };
  return { title, provider, matches };
}
export function stableAccessibleName(name: string) { return name.replace(/\s+\d+\s+unread\s+messages?\s*$/i, '').trimEnd(); }
export function accessibleSelector(windowTitle: string, name: string, controlType: string, nameMatch: AccessibleNameMatch = 'IgnoreUnreadCount') {
  // Encode UTF-8 without depending on Node Buffer in the renderer.
  const json = JSON.stringify({ name: nameMatch === 'IgnoreUnreadCount' ? stableAccessibleName(name) : name, controlType, nameMatch });
  return `window:${windowTitle} > msaa:${btoa(Array.from(new TextEncoder().encode(json), byte => String.fromCharCode(byte)).join(''))}`;
}
