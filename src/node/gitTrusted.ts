// AFD-561: a repository's own config can name programs that git starts (gpg.program, core.fsmonitor,
// core.sshCommand, …). So the extension runs no git in a workspace that is not trusted yet: every
// git helper it can reach before that asks here. The MCP server and the tests have no such state.

export class GitNotTrusted extends Error {
  constructor() {
    super(
      'Git is used here once you trust the workspace: a repository can name programs git starts',
    );
    this.name = 'GitNotTrusted';
  }
}

let trusted = () => true;

/** Set once by the extension: whether the workspace is trusted now. */
export function gitWaitsForTrust(isTrusted: () => boolean): void {
  trusted = isTrusted;
}

/** Throws GitNotTrusted when git must not run yet. */
export function needGitTrust(): void {
  if (!trusted()) throw new GitNotTrusted();
}
