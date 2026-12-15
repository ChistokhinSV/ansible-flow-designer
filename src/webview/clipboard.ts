// Copy and paste of nodes (AFD-17). The text goes through the system clipboard, so a copy pastes
// into another flow, another spot or level of this one, or a text file kept as a snippet. Keys go
// through the document's copy/paste events (VS Code's own Ctrl+C / Ctrl+V); buttons and the
// palette commands go through the host, which owns the clipboard there. Cut (AFD-18) is a copy
// followed by one delete.
import { copyNodes } from '../core/flow/clipboard';
import type { Position, Ulid } from '../core/flow/types';
import { command, send } from './bus';
import { CODE_READS } from './modes';
import { useUi } from './store';
import { levelView, unplacedPositions } from './viewModel';

/**
 * Nodes and annotations (default: the selected ones) as clipboard text; undefined when there are
 * none. The Notes on copied nodes come along (AFD-65).
 */
export function selectionText(
  nodes?: Ulid[],
  annotations?: Ulid[],
): { text: string; count: number } | undefined {
  const { selection, snapshot } = useUi.getState();
  const ids = nodes ?? selection.nodes ?? (selection.node ? [selection.node] : []);
  const notes = annotations ?? (nodes ? [] : (selection.annotations ?? []));
  if (!snapshot?.doc || ids.length + notes.length === 0) return undefined;
  const text = copyNodes(snapshot.doc, ids, snapshot.autoPositions, notes);
  return text ? { text, count: ids.length + notes.length } : undefined;
}

/** Copy through the host (buttons, menus, palette command). */
export function copySelection(nodes?: Ulid[], annotations?: Ulid[]): void {
  const copied = selectionText(nodes, annotations);
  if (copied) send({ type: 'copyText', ...copied });
  else useUi.getState().setError('Select the nodes to copy first');
}

let placeOf: () => Position | undefined = () => undefined;
let last: { at: Position; times: number } | undefined;

/** The canvas tells where a paste lands: the pointer, else the middle of the view. */
export function setPastePlace(place: () => Position | undefined): void {
  placeOf = place;
}

/** Where something added from the keyboard lands: the same place a paste would (AFD-47). */
export function canvasPlace(): Position | undefined {
  return placeOf();
}

/**
 * Pastes on the open level and selects what was pasted; a repeat at one spot steps aside. `spot`
 * (the context menu's place on the canvas) wins over where the pointer is.
 */
export async function pasteText(text: string, spot?: Position): Promise<Ulid[]> {
  const ui = useUi.getState();
  if (!ui.snapshot?.doc) return [];
  if (ui.mode !== 'design') {
    ui.setError(
      ui.mode === 'run'
        ? 'The graph is read-only in Run mode: switch to Design to paste'
        : `${CODE_READS} Switch to Design to paste.`,
    );
    return [];
  }
  const at = spot ?? placeOf();
  if (at && last && last.at.x === at.x && last.at.y === at.y) last.times += 1;
  else last = at ? { at, times: 0 } : undefined;
  const step = (last?.times ?? 0) * 32;
  // Nodes still at auto-layout positions are written too, so the paste does not move them.
  const freeze = unplacedPositions(
    levelView(ui.snapshot, ui.optimistic, ui.level),
    ui.snapshot.doc.layout,
  );
  const ack = await command({
    kind: 'pasteNodes',
    text,
    level: ui.level,
    ...(at ? { position: { x: at.x + step, y: at.y + step } } : {}),
    ...(Object.keys(freeze).length > 0 ? { freeze } : {}),
  });
  if (!ack.ok) {
    useUi.getState().setError(ack.error ?? 'Nothing was pasted');
    return [];
  }
  const pasted = ack.pasted ?? [];
  if (pasted.length > 1) useUi.getState().select({ nodes: pasted });
  else if (pasted[0]) useUi.getState().select({ node: pasted[0] });
  return pasted;
}

/**
 * Typing in a field, or text selected in a panel, keeps the browser's own copy and paste. Text
 * selected on the canvas does not count: a right-click there can select a word of a node title.
 */
function ownedByText(): boolean {
  const active = document.activeElement as HTMLElement | null;
  if (active?.closest('input, textarea, select, [contenteditable="true"]')) return true;
  const selected = document.getSelection();
  if (!selected?.toString()) return false;
  const at = selected.anchorNode;
  const element = at instanceof Element ? at : at?.parentElement;
  return !element?.closest('.react-flow');
}

/** Document copy, cut and paste listeners for the canvas; returns the cleanup. */
export function installClipboard(deleteNodes: (nodes: Ulid[]) => void): () => void {
  const onCopy = (e: ClipboardEvent) => {
    if (ownedByText() || !e.clipboardData) return;
    const copied = selectionText();
    if (!copied) return;
    e.clipboardData.setData('text/plain', copied.text);
    e.preventDefault();
  };
  const onCut = (e: ClipboardEvent) => {
    if (ownedByText() || !e.clipboardData) return;
    const { selection } = useUi.getState();
    const nodes = selection.nodes ?? (selection.node ? [selection.node] : []);
    const copied = selectionText(nodes);
    if (!copied) return;
    e.clipboardData.setData('text/plain', copied.text);
    e.preventDefault();
    if (useUi.getState().mode !== 'design')
      useUi.getState().setError('The graph is read-only outside Design mode: copied, not cut');
    else deleteNodes(nodes);
  };
  const onPaste = (e: ClipboardEvent) => {
    if (ownedByText()) return;
    const text = e.clipboardData?.getData('text/plain');
    if (!text?.trim()) return;
    e.preventDefault();
    void pasteText(text);
  };
  document.addEventListener('copy', onCopy);
  document.addEventListener('cut', onCut);
  document.addEventListener('paste', onPaste);
  return () => {
    document.removeEventListener('copy', onCopy);
    document.removeEventListener('cut', onCut);
    document.removeEventListener('paste', onPaste);
  };
}
