// AFD-443: the variables a flow says are set outside it (flow.external_vars): the inventory, extra
// vars, a credential. Until now only the unknown-variable fix or a text editor wrote them. A name
// here is known to every step, so reading it raises no unknown-variable problem.
import { run } from '../actions';
import { TypedNote, useTyped } from '../typed';
import { Fold } from './Fold';

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function ExternalVars({ vars }: { vars: Record<string, string> | undefined }) {
  const names = Object.keys(vars ?? {});
  // Kept until it is added: one typed here and not added was gone with the panel.
  const nameBox = useTyped('New external variable', '');
  const whereBox = useTyped('Where the new variable is set', '');
  const name = nameBox.text;
  const where = whereBox.text;
  const set = (patch: Record<string, string | null>) =>
    run({ kind: 'updateFlow', patch: { external_vars: patch } });
  const taken = names.includes(name.trim());
  const problem =
    name.trim() === ''
      ? undefined
      : !NAME.test(name.trim())
        ? 'A variable name: letters, digits and _'
        : taken
          ? `${name.trim()} is listed already`
          : undefined;
  const add = () => {
    const n = name.trim();
    if (!n || problem) return;
    void set({ [n]: where.trim() || 'set at run time' }).then((ack) => {
      // AFD-505: refused: what was typed comes back, to be added again.
      if (ack.ok) return;
      nameBox.restore(name);
      whereBox.restore(where);
    });
    nameBox.revert();
    whereBox.revert();
  };
  return (
    <Fold
      id="flow-external-vars"
      defaultOpen={names.length > 0}
      summary={`External variables${names.length ? ` (${names.length})` : ''}`}
    >
      <div className="afd-external-vars" data-external-vars={names.length}>
        <p className="muted">
          Variables set outside the flow when it runs (the inventory, extra vars, a credential), and
          where each comes from. Steps may read them without an input.
        </p>
        {names.map((n) => (
          <div key={n} className="afd-list-row" data-external-var={n}>
            <span className="mono afd-freevar-name">{n}</span>
            <Where name={n} value={vars?.[n] ?? ''} onCommit={(v) => void set({ [n]: v })} />
            <button
              type="button"
              className="icon"
              aria-label={`Remove ${n}`}
              title={`Remove ${n}`}
              onClick={() => void set({ [n]: null })}
            >
              <span className="codicon codicon-close" aria-hidden="true" />
            </button>
          </div>
        ))}
        <div className="afd-list-row">
          <input
            className={`afd-input mono afd-external-name${problem ? ' invalid' : ''}`}
            aria-label="New external variable"
            placeholder="variable_name"
            value={name}
            onChange={(e) => nameBox.change(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') add();
            }}
          />
          <input
            className="afd-input"
            aria-label="Where it is set"
            placeholder="where it is set, e.g. group_vars/all"
            value={where}
            onChange={(e) => whereBox.change(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') add();
            }}
          />
          <button type="button" disabled={!name.trim() || !!problem} onClick={add}>
            Add variable
          </button>
        </div>
        {problem ? <div className="afd-field-error">{problem}</div> : null}
      </div>
    </Fold>
  );
}

/** Where a variable is set: saved when the field is left or Enter is pressed, Escape puts it back. */
function Where({
  name,
  value,
  onCommit,
}: {
  name: string;
  value: string;
  onCommit(v: string): void;
}) {
  const typed = useTyped(`Where ${name} is set`, value);
  const draft = typed.text;
  const commit = (opts?: { retry?: boolean; mine?: boolean }) => {
    if (draft.trim() === value) typed.revert();
    else typed.save(onCommit, opts);
  };
  return (
    <>
      <input
        className="afd-input"
        aria-label={`Where ${name} is set`}
        value={draft}
        onChange={(e) => typed.change(e.target.value)}
        onBlur={() => commit()}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit({ retry: true });
          if (e.key === 'Escape') {
            e.stopPropagation();
            typed.revert();
          }
        }}
      />
      <TypedNote typed={typed} save={() => commit({ mine: true })} />
    </>
  );
}
