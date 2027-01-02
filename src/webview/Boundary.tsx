// AFD-538: an error while drawing took the whole designer from the screen, with the text typed in it.
// A boundary keeps the rest, says what happened and draws again. The typed text is kept outside the
// components (typed.tsx), so the fields have it again; it is shown here too, to copy, in case the
// field cannot be drawn.
import { Component, type ReactNode, useEffect } from 'react';
import { ROOT } from '../core/flow/model';
import { send } from './bus';
import { useUi } from './store';
import { inVsCode } from './transport';
import { installTyped, TypedTexts } from './typed';

/** As the designer opens: what was selected or open may be what cannot be drawn. */
function startOver(): void {
  const ui = useUi.getState();
  useUi.setState({
    // The host sends it again when the designer says it is ready.
    snapshot: null,
    optimistic: {},
    selection: {},
    level: ROOT,
    expandedSubflows: [],
    editingAnnotation: null,
    pendingBinding: null,
    leave: null,
    lens: null,
    lensView: null,
    lensTab: false,
    scenariosOpen: false,
    scenariosTab: false,
    quickAdd: null,
    portMenu: null,
    contextMenu: null,
    pick: null,
    decide: null,
    preview: null,
    launch: null,
    hostPick: null,
    ignore: null,
    accept: null,
    testedReason: null,
    pointEdit: null,
    // A viewer is held in its mode.
    ...(ui.viewer ? {} : { mode: 'design', detailsTab: 'general' }),
  });
}

function DrawError({ error, again }: { error: string; again(): void }) {
  // The browser still asks before a reload takes the typed text.
  useEffect(installTyped, []);
  return (
    <div className="afd-not-a-flow" role="alert" data-draw-error="designer">
      <h1>The designer could not be drawn</h1>
      <p>
        Something in this flow, or in what was open, stopped it. The flow's file is as it was last
        saved. Draw it again: it opens at the top level with nothing selected.
      </p>
      <pre className="afd-not-a-flow-error">{error}</pre>
      <TypedTexts />
      <div className="afd-not-a-flow-actions">
        <button
          type="button"
          onClick={() => {
            startOver();
            again();
          }}
        >
          Draw Again
        </button>
        {inVsCode() ? (
          <button type="button" className="secondary" onClick={() => send({ type: 'openText' })}>
            Open in Text Editor
          </button>
        ) : null}
      </div>
    </div>
  );
}

function PanelError({ error, again }: { error: string; again(): void }) {
  return (
    <div className="afd-panel-body" role="alert" data-draw-error="panel">
      <p>This panel could not be drawn. The canvas goes on: select another step, or try again.</p>
      <pre className="afd-not-a-flow-error">{error}</pre>
      <TypedTexts />
      <button type="button" onClick={again}>
        Try Again
      </button>
    </div>
  );
}

/** Around the designer, or around the side panel (`panel`), which then fails alone. */
export class Boundary extends Component<
  { panel?: boolean; children: ReactNode },
  { error?: string }
> {
  override state: { error?: string } = {};

  static getDerivedStateFromError(e: unknown) {
    return { error: (e instanceof Error && e.message) || String(e) };
  }

  override render() {
    const { error } = this.state;
    if (error === undefined) return this.props.children;
    const again = () => this.setState({ error: undefined });
    return this.props.panel ? (
      <PanelError error={error} again={again} />
    ) : (
      <DrawError error={error} again={again} />
    );
  }
}
