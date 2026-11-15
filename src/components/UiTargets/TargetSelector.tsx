import { useState, type ReactNode } from 'react';
import { useUiTargetStore } from '../../store/uiTargetStore';
import { useWorkflowStore } from '../../store/workflowStore';
import { useUiStore } from '../../store/uiStore';
import { Icon } from '../Icon';
import { SelectorEditor } from '../UiExplorer/SelectorEditor';
import { readableSelector } from '../../shared/selectorEditor';
import './UiTargets.css';

export function TargetSelector({ nodeId, property, targetType, application, children }: {
  nodeId: string; property: string; targetType: 'browser' | 'desktop'; application: string; children: ReactNode;
}) {
  const { targets } = useUiTargetStore();
  const [editorOpen, setEditorOpen] = useState(false);
  const { nodes, bindUiTarget } = useWorkflowStore();
  const node = nodes.find((n) => n.id === nodeId);
  if (!node) return null;
  const id = node.data.targetBindings?.[property];
  const target = targets.find((t) => t.id === id);
  const manage = () => {
    useUiStore.setState({ activeBottomPanelTab: 'targets', selectedUiTargetId: id || null, uiTargetDraft: null });
  };
  const localSelector = String(node.data.properties[property] || '');
  const explore = (selector: string) => useUiStore.setState({ activeBottomPanelTab: 'explorer', explorerExpanded: true, explorerTargetProperty: property, explorerRequest: { selector, application } });
  return <div className="target-selector">
    {targetType === 'desktop' && <button type="button" className="target-selector__save" onClick={() => useUiStore.setState({ activeBottomPanelTab: 'explorer', explorerExpanded: true, explorerTargetProperty: property, explorerRequest: { selector: id ? target?.selector ?? '' : String(node.data.properties[property] || ''), application: target?.application || application } })}><Icon name="search" size={13} />Open in UI Explorer</button>}
    <select aria-label={`Shared UI target for ${property}`} value={id || ''} onChange={(e) => bindUiTarget(nodeId, property, e.target.value || null)}>
      <option value="">Local selector</option>
      {id && !target && <option value={id}>Missing target — reconnect</option>}
      {targets.filter((t) => t.targetType === targetType || t.id === id).sort((a, b) => `${a.application}/${a.name}`.localeCompare(`${b.application}/${b.name}`)).map((t) => <option key={t.id} value={t.id}>{t.application ? `${t.application} / ` : ''}{t.name}</option>)}
    </select>
    {id ? <>
      <textarea className={`target-selector__resolved${!target ? ' target-selector__resolved--missing' : ''}`} aria-label="Shared selector" value={target?.selector || 'Target missing. Choose another target or unlink to use a local selector.'} readOnly rows={3} />
      <div className="target-selector__actions"><button type="button" onClick={manage}><Icon name="layers" size={13} />Edit in library</button><button type="button" onClick={() => bindUiTarget(nodeId, property, null)}>Unlink</button></div>
      <span className="target-selector__hint">{target ? 'Linked · always uses the current library selector.' : 'Running is blocked until this reference is repaired.'}</span>
    </> : <>
      {targetType === 'desktop' ? <div className="target-selector__editor-row"><textarea aria-label="Desktop selector preview" readOnly rows={3} value={readableSelector(localSelector)} onDoubleClick={() => setEditorOpen(true)} /><button type="button" title="Edit selector" aria-label="Edit selector" onClick={() => setEditorOpen(true)}>...</button></div> : children}
      <button type="button" className="target-selector__save" disabled={!String(node.data.properties[property] || '').trim()} onClick={() => useUiStore.setState({
        activeBottomPanelTab: 'targets', selectedUiTargetId: null,
        uiTargetDraft: { nodeId, property, selector: String(node.data.properties[property] || ''), targetType, application, name: node.data.label },
      })}><Icon name="plus" size={13} />Save as shared target</button>
    </>}
    {editorOpen && <SelectorEditor value={localSelector} application={application} onClose={() => setEditorOpen(false)} onExplore={explore} onSave={selector => {
      const store = useWorkflowStore.getState(), current = store.nodes.find(n => n.id === nodeId);
      if (current && !current.data.targetBindings?.[property]) store.updateNodeProperties(nodeId, { ...current.data.properties, [property]: selector });
    }} />}
  </div>;
}
