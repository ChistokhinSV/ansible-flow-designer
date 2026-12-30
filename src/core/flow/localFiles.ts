// Files a step reads from the repository (AFD-291): a template's or a copy's source, a script, a
// vars file. Generated plays run from flows/<key>/generated, where Ansible would look for them, so a
// relative path in a step means the repository root: the generator writes it from
// `{{ afd_repo_root }}`, and the host warns when the file is not there. Import (AFD-176) already
// writes the paths it finds that way, searched as Ansible does from the source playbook.
import { shortName } from '../import/builtins';

interface LocalFileSpec {
  param: string;
  sub: string;
}
const TEMPLATE: LocalFileSpec = { param: 'src', sub: 'templates' };
const FILE: LocalFileSpec = { param: 'src', sub: 'files' };
/**
 * A network module's `src`: ansible.netcommon's action plugin reads it on the controller before it
 * connects, in a play only from the play's folder and from templates/ of the folder the run starts
 * in. `src` of net_get, and `replace_src`, are paths on the device.
 */
export const NETWORK_FILE: LocalFileSpec = { ...TEMPLATE };

/** Modules that read a local file, the parameter naming it and the subfolder Ansible looks in. */
export const LOCAL_FILES: Record<string, LocalFileSpec> = {
  template: TEMPLATE,
  win_template: TEMPLATE,
  copy: FILE,
  win_copy: FILE,
  unarchive: FILE,
  script: { param: 'cmd', sub: 'files' },
  include_vars: { param: 'file', sub: 'vars' },
  net_put: NETWORK_FILE,
  'ansible.netcommon.net_put': NETWORK_FILE,
};
// cisco.ios.ios_config and the like, and ios_config, which ansible-core knows them by too.
for (const collection of 'arista.eos cisco.asa cisco.ios cisco.iosxr cisco.nxos dellemc.enterprise_sonic dellemc.os10 junipernetworks.junos vyos.vyos'.split(
  ' ',
)) {
  const module = `${/[a-z0-9]+$/.exec(collection)}_config`;
  LOCAL_FILES[module] = LOCAL_FILES[`${collection}.${module}`] = NETWORK_FILE;
}

/** The variable generated plays set to the repository root. */
export const REPO_ROOT_VAR = 'afd_repo_root';

/**
 * The repository file a module step names by a relative path, as written; undefined when it names
 * none (another module, a remote source, an absolute path, one that begins with a template and may be
 * absolute). With a template after a fixed folder (`configs/{{ inventory_hostname }}.cfg`) only the
 * `folder` is known: the file is a run's to choose.
 *
 * `asWritten`: a path that climbs (`../../../configs/{{ x }}.cfg`) and has a template, or is a network
 * module's. Generated code always had it as the step has it, so Ansible finds it from generated/;
 * from the root it would be another file (AFD-560). A template's or a copy's fixed `../` path always
 * was from the root.
 */
export function localFileOf(
  module: string,
  params: unknown,
): { param: string; path: string; folder?: string; asWritten?: true } | undefined {
  const spec = LOCAL_FILES[shortName(module).replace(/^ansible\.windows\./, '')];
  if (!spec || !params || typeof params !== 'object' || Array.isArray(params)) return undefined;
  const map = params as Record<string, unknown>;
  if (/^(yes|true|on|1)$/i.test(String(map.remote_src).trim())) return undefined;
  let written = map[spec.param];
  if (spec.param === 'cmd' && typeof written === 'string') written = written.trim().split(/\s+/)[0];
  if (typeof written !== 'string' || !written.trim()) return undefined;
  const path = written.trim().replace(/^\.\//, '');
  if (/^([/~\\]|[A-Za-z]:)/.test(path)) return undefined;
  if (spec === NETWORK_FILE && /^[\w+.-]+:/.test(path)) return undefined;
  const template = path.search(/\{[{%]/);
  const climbs = path.startsWith('../') && (template >= 0 || spec === NETWORK_FILE);
  const file = { param: spec.param, path, ...(climbs ? { asWritten: true as const } : {}) };
  if (template < 0) return file;
  const end = path.lastIndexOf('/', template);
  return end > 0 ? { ...file, folder: path.slice(0, end) } : undefined;
}

/** The params with a relative repository file written from `{{ afd_repo_root }}`. */
export function rootedParams(module: string, params: unknown): unknown {
  const file = localFileOf(module, params);
  if (!file || file.asWritten) return params;
  const map = { ...(params as Record<string, unknown>) };
  const rooted = `{{ ${REPO_ROOT_VAR} }}/${file.path}`;
  map[file.param] = file.param === 'cmd' ? String(map.cmd).replace(/^\s*\S+/, rooted) : rooted;
  // Without `dest` the device's file is named as `src` is written: not by the path here.
  if (/net_put$/.test(module)) map.dest ??= file.path;
  return map;
}
