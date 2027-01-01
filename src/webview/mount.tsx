// The designer in a web page (ADR-0036, AFD-269): the entry of @ansible-flow/designer. main.tsx is
// the entry inside VS Code.
import '@xyflow/react/dist/style.css';
import '@vscode/codicons/dist/codicon.css';
import './styles/index.css';
import { createRoot } from 'react-dom/client';
import type { Palette, ThemeKind } from '../core/theme';
import { App } from './App';
import { Boundary } from './Boundary';
import { setTransport } from './bus';
import { applyStandaloneTheme } from './theme/standalone';
import type { DesignerTransport } from './transport';
import { enterViewer } from './viewer';

export type { Palette, ThemeKind } from '../core/theme';
export type { DesignerTransport } from './transport';

/** A theme kind, or `auto`: light or dark as the browser prefers, and it follows a change. */
export type ThemeChoice = ThemeKind | 'auto';

export interface MountOptions {
  /** How the designer talks to its host. */
  transport: DesignerTransport;
  /** Default `auto`. */
  theme?: ThemeChoice;
  /**
   * AFD-383: the page's own colours for the canvas, as values of the `--vscode-*` variables it
   * reads (`{'--vscode-editor-background': '#12171e'}`), laid over the theme's in light and dark.
   * Only colours are taken. Give the colours of the theme in use; `setPalette` changes them.
   */
  palette?: Palette;
  /**
   * The designer only shows and runs the flow (AFD-270), whatever the host's `config` says. The
   * host must still refuse what a viewer may not send (`@ansible-flow/core/viewer`).
   */
  viewer?: boolean;
}

export interface MountedDesigner {
  setTheme(theme: ThemeChoice): void;
  /** AFD-383: new colours for the canvas, as `palette`; `undefined` goes back to the theme's. */
  setPalette(palette: Palette | undefined): void;
  /** Removes the designer from the element. The page's theme class and variables stay. */
  unmount(): void;
}

/**
 * Shows the designer in `el`. The designer is made to be the whole page, as it is in a VS Code
 * webview: its stylesheet styles <body>, its keys are handled on the window and its menus open on
 * <body>. Give it a page or an iframe of its own; `el` fills its parent.
 */
export function mount(el: HTMLElement, options: MountOptions): MountedDesigner {
  setTransport(options.transport);
  if (options.viewer) enterViewer();
  const doc = el.ownerDocument;
  const dark = doc.defaultView?.matchMedia?.('(prefers-color-scheme: dark)');
  let choice: ThemeChoice = options.theme ?? 'auto';
  let palette = options.palette;
  const apply = () =>
    applyStandaloneTheme(
      doc,
      choice === 'auto' ? (dark?.matches ? 'dark' : 'light') : choice,
      palette,
    );
  apply();
  dark?.addEventListener('change', apply);
  el.style.height = '100%';
  const root = createRoot(el);
  root.render(
    <Boundary>
      <App />
    </Boundary>,
  );
  return {
    setTheme(theme) {
      choice = theme;
      apply();
    },
    setPalette(next) {
      palette = next;
      apply();
    },
    unmount() {
      dark?.removeEventListener('change', apply);
      root.unmount();
    },
  };
}
