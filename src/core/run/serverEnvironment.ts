// AFD-438: the environments of the connected Ansible Flow Server in Switch Ansible Environment…:
// use one's modules for pickers and checks (no image needed), or also run locally in its image
// when this machine can pull it. Pure: what the list says and what a pick writes.

export interface ServerEnvironmentFacts {
  id: string;
  name: string;
  pull?: { image?: string; why?: string };
  catalog?: { collections?: Record<string, string> };
}

export interface ServerChoice {
  label: string;
  detail: string;
  current: boolean;
  /** The environment's name, or '' for none. */
  environment: string;
  /** Set: local runs move into this image too. */
  image?: string;
}

const count = (e: ServerEnvironmentFacts) => {
  const n = Object.keys(e.catalog?.collections ?? {}).length;
  return n ? `${n} collection${n === 1 ? '' : 's'}` : 'its collections';
};

/**
 * `engine`: Docker or Podman is on this machine. `now`: the server environment in use and the
 * image local runs use.
 */
export function serverChoices(
  environments: readonly ServerEnvironmentFacts[],
  now: { environment: string; image: string },
  engine: boolean,
): ServerChoice[] {
  const out: ServerChoice[] = [];
  for (const e of environments) {
    const image = e.pull?.image;
    const inImage = !!image && now.image === image;
    const used = now.environment === e.name;
    const noImage = image
      ? engine
        ? ''
        : ' Local runs in its image need Docker or Podman.'
      : ` Local runs in its image: no. ${e.pull?.why ?? 'It has no image another machine can pull'}.`;
    out.push({
      label: `Server: ${e.name}, modules only`,
      detail: `Pickers and checks use ${count(e)} of the server's environment; local runs stay where they are.${noImage}`,
      current: used && !inImage,
      environment: e.name,
    });
    if (image && engine)
      out.push({
        label: `Server: ${e.name}, and run locally in its image`,
        detail: `${image}: the first local run pulls it (sign in to its registry first if it asks)`,
        current: used && inImage,
        environment: e.name,
        image,
      });
  }
  if (now.environment)
    out.push({
      label: 'Server: no environment',
      detail: 'Pickers and checks use the local environment again',
      current: false,
      environment: '',
    });
  return out;
}
