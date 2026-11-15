import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { compileSelector, describeSelector, readableSelector, selectorXml, type SelectorDescription } from '../../shared/selectorEditor';
import { DesktopPickerModal } from '../Recorder/DesktopPickerModal';
import { Icon } from '../Icon';
import './SelectorEditor.css';

export function SelectorEditor({ value, application = '', onSave, onClose, onExplore }: {
  value: string; application?: string; onSave: (selector: string) => void; onClose: () => void; onExplore: (selector: string) => void;
}) {
  const [text, setText] = useState(() => readableSelector(value));
  const [dirty, setDirty] = useState(false), [picking, setPicking] = useState(false), [busy, setBusy] = useState(false);
  const [status, setStatus] = useState(''), [error, setError] = useState('');
  const [attributeDraft, setAttributeDraft] = useState<SelectorDescription | null>(() => { try { return describeSelector(value); } catch { return null; } });
  const dialog = useRef<HTMLDivElement>(null), generation = useRef(0);
  const description = attributeDraft;
  let compiled = '', parseError = '';
  try { compiled = dirty ? compileSelector(text) : value; }
  catch (reason) { parseError = reason instanceof Error ? reason.message : 'Invalid selector.'; }
  const change = (next: string, attributes?: SelectorDescription) => {
    generation.current++; setBusy(false); setText(next); setDirty(true); setStatus(''); setError('');
    if (attributes) setAttributeDraft(attributes);
    else { try { setAttributeDraft(describeSelector(compileSelector(next))); } catch { setAttributeDraft(null); } }
  };
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.focus();
    return () => { generation.current++; previous?.focus(); };
  }, []);
  useEffect(() => { if (!picking) dialog.current?.focus(); }, [picking]);
  const validate = async (highlight = false) => {
    const id = ++generation.current; setBusy(true); setError(''); setStatus('');
    try {
      const api = (window as any).electronAPI;
      if (!api?.validateUiSelector) throw Error('Validation requires the Windows desktop build.');
      const result = await api.validateUiSelector(compiled, highlight);
      if (id === generation.current) result.ok ? setStatus(`${highlight ? 'Highlighted' : 'Valid selector'} · ${result.name}`) : setError('No target found.');
    } catch (reason) { if (id === generation.current) setError(reason instanceof Error ? reason.message : 'Validation failed.'); }
    finally { if (id === generation.current) setBusy(false); }
  };
  const updateDescription = (next: SelectorDescription) => change(selectorXml(next), next);
  return createPortal(<>{!picking && <div className="selector-editor-overlay">
    <div className="selector-editor" role="dialog" aria-modal="true" aria-label="Selector Editor" tabIndex={-1} ref={dialog} onKeyDown={event => {
      if (event.key === 'Escape') { event.stopPropagation(); onClose(); }
      if (event.key === 'Tab') {
        const controls = Array.from(dialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),textarea,select:not(:disabled),summary') ?? []);
        const first = controls[0], last = controls[controls.length - 1];
        if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    }}>
      <header><div><Icon name="cursor" /><strong>Selector Editor</strong><span>Desktop target</span></div><button aria-label="Close selector editor" onClick={onClose}><Icon name="close" size={16} /></button></header>
      <div className="selector-editor-toolbar">
        <button className="selector-editor-validate" disabled={busy || !compiled || !!parseError} onClick={() => void validate()}><Icon name="check" size={16} />{busy ? 'Working…' : 'Validate'}</button>
        <button disabled={busy} onClick={() => setPicking(true)}><Icon name="cursor" size={16} />Indicate Element</button>
        <button disabled={busy || !compiled || !!parseError} onClick={() => void validate(true)}><Icon name="search" size={16} />Highlight</button>
      </div>
      {status && <div role="status" className="selector-editor-status"><Icon name="check" size={16} />{status}</div>}
      {(error || parseError) && <div role="alert" className="selector-editor-error">{error || parseError}</div>}
      <div className="selector-editor-body">
        <details open><summary>Edit Attributes</summary>{description ? <div className="selector-editor-attributes">
          <div className="selector-editor-attribute"><input type="checkbox" aria-label="Include window title" checked disabled /><span>title</span><input aria-label="Window title attribute" value={description.title} onChange={e => updateDescription({ ...description!, title: e.target.value })} /></div>
          <div className="selector-editor-attribute"><input type="checkbox" aria-label="Include provider" checked disabled /><span>provider</span><span className="selector-editor-provider">{description.provider === 'msaa' ? 'MSAA' : 'UI Automation'}</span></div>
          {description.attributes.map((attribute, index) => <div className="selector-editor-attribute" key={attribute.name}>
            <input type="checkbox" aria-label={`Include ${attribute.name}`} checked={attribute.enabled} disabled={attribute.required} title={attribute.required ? 'Required for this provider' : 'Include in matching'} onChange={e => updateDescription({ ...description!, attributes: description!.attributes.map((a, i) => i === index ? { ...a, enabled: e.target.checked } : a) })} />
            <span>{attribute.name}{attribute.required && <small> *</small>}</span>
            {attribute.name === 'nameMatch' ? <select aria-label="nameMatch attribute" disabled={!attribute.enabled} value={attribute.value} onChange={e => updateDescription({ ...description!, attributes: description!.attributes.map((a, i) => i === index ? { ...a, value: e.target.value } : a) })}><option value="IgnoreUnreadCount">Ignore trailing unread count</option><option value="Exact">Exact name</option></select> : <input aria-label={`${attribute.name} attribute`} disabled={!attribute.enabled} value={attribute.value} onChange={e => updateDescription({ ...description!, attributes: description!.attributes.map((a, i) => i === index ? { ...a, value: e.target.value } : a) })} />}
          </div>)}
        </div> : <p>Indicate an element, or edit the selector text below.</p>}<small>* Required attributes stay enabled.</small></details>
        <details open><summary>Edit Selector</summary><textarea aria-label="Selector editor text" spellCheck={false} value={text} onChange={e => change(e.target.value)} rows={5} /></details>
      </div>
      <footer><button className="selector-editor-link" disabled={!!parseError || busy || !compiled} onClick={() => { onExplore(compiled); onClose(); }}>Open in UI Explorer<Icon name="arrowRight" size={14} /></button><div><button onClick={onClose}>Cancel</button><button className="selector-editor-confirm" disabled={!!parseError || busy || !compiled} onClick={() => { onSave(compiled); onClose(); }}>OK</button></div></footer>
    </div>
  </div>}{picking && <DesktopPickerModal windowTitle={description?.title || application} onClose={() => setPicking(false)} onSelect={selector => { change(readableSelector(selector)); setPicking(false); }} />}</>, document.body);
}
