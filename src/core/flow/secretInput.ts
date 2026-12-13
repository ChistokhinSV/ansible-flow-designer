// AFD-442: whether an input is a secret. Its own `secret` flag decides; with none, the name does
// (the import's rule, AFD-28). One place, so the launch dialog, the prompts, the run's files, the
// tools and a server's launch configurations agree.
import { SECRET } from '../import/secrets';
import type { ContractField, FlowDocument } from './types';

/** An input by its field: the flag when set, else whether the name looks secret. */
export function fieldSecret(
  name: string,
  field: Pick<ContractField, 'secret'> | undefined,
): boolean {
  return typeof field?.secret === 'boolean' ? field.secret : SECRET.test(name);
}

/** A flow input (what a run is given) by name; a name the flow does not declare goes by its looks. */
export function flowInputSecret(
  doc: Pick<FlowDocument, 'flow'> | undefined,
  name: string,
): boolean {
  return fieldSecret(name, doc?.flow?.inputs?.[name]);
}
