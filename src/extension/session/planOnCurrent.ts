// AFD-530: an edit is made of places in the text it was planned from. While a plan waits for
// something (the scenarios file to follow a rename), a person can type in the text editor or an
// agent can write: applied then, the places are wrong and the YAML is damaged. So a plan whose text
// is no longer the document's is made again from the text as it is now.

/** Plans made before the command is refused: somebody types without a stop. */
const TRIES = 5;

export const TYPED_MEANWHILE =
  'The flow was being changed in the text editor at the same moment, so this change was not made: try it again';

/**
 * The plan for the text as it is now, or undefined when the text changed during every try. `plan`
 * answers with the text it read; the caller applies the edits without waiting for anything else.
 */
export async function planOnCurrent<T extends { text: string }>(
  textNow: () => string,
  plan: () => Promise<T>,
): Promise<T | undefined> {
  for (let i = 0; i < TRIES; i++) {
    const made = await plan();
    if (textNow() === made.text) return made;
  }
  return undefined;
}
