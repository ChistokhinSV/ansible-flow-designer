# Contract with Ansible Flow Server

What a client of [Ansible Flow Server](https://github.com/ChistokhinSV/ansible-flow-server) (the
VS Code extension's runner target) relies on, as data. The server replays these exchanges against
its real routes in its tests; a client replays them against a mock server. A change either side
makes that breaks the other shows in that side's tests.

Shipped in `@ansible-flow/assets` (`contractDir`).

## `server-api.json`

- `world`: what the server holds before the first exchange: people (`users`), access tokens
  (`tokens`, by name: owner, `readOnly`), one workspace, the owner's grants on it (`grants`), one
  project whose repository is the folder `repo/` committed on `branch` (`library`: its subflows
  are offered to every project, AFD-295), and its operations (`operations`; `launchConfigs`
  before version 2).
- `exchanges`, in order. Each has a `request` (`method`, `path`, `token`: a name from
  `tokens`, none for no sign-in; `body`), the `response` it gets (`status`, `body` pattern) and
  `capture`: values of the response body kept by name for later paths and patterns
  (`"0.id"`: the `id` of the first element).

A body pattern matches the response body when:

| Pattern                                | Matches                                                          |
| -------------------------------------- | ---------------------------------------------------------------- |
| an object                              | an object that has each named key, each matching; others ignored |
| an array                               | an array of the same length, element by element                  |
| `{ "$items": p }`                      | an array whose every element matches `p`                         |
| `{ "$includes": p }`                   | an array with at least one element that matches `p`              |
| `{ "$contains": "t" }`                 | a string that contains `t`                                       |
| `"$string"`, `"$number"`, `"$boolean"` | a value of that type                                             |
| `"$uuid"`, `"$commit"`, `"$time"`      | a UUID, a 40-character git commit id, an ISO 8601 time           |
| `"$any"`                               | anything, also nothing                                           |
| `"${name}"`                            | the value captured as `name`                                     |
| anything else                          | that value                                                       |

The `version` at the top changes when a pattern's meaning changes.

- **2:** the server's launch configurations are operations (its 1.4): the routes are
  `/api/v1/projects/<id>/operations` and `/api/v1/operations/<id>/check` and `/launch`, the old
  `launch-configs` routes are gone, and `meta.features` names `operations`, which a client tests
  for before it calls them. New pattern `$includes`.
- **3:** the server's 2.0 API: every route is under `/api/v2`, and the first exchange is
  `GET /api/meta`, whose `apis.v2.features` a client reads before any other call (it refuses a
  server without v2). A request may name `headers` the server must get: a launch sends an
  `Idempotency-Key` (the value here is the replay's; a client sends one of its own). A check
  answers `expect`, the fingerprint a real launch of the same body sends back.

## `repo/`

The project's files: a flow (`hello`), a flow with a subflow the library offers (`shared`), an
inventory, and a flow in a format newer than any server reads, which the server must refuse to
run.

## `impact.json` and `flows/`

The impact model: what a run of a flow may do, read from the flow before it runs
(`impactOf` in `@ansible-flow/core/run/impact`). `codes` lists its codes in order:
`may-change`, `runs-in-check`, `unknown` and `approvals-skipped`. Each of `cases` names a flow
(a path in this folder) with the `contact` it has, its `steps` under each part of the impact (by
key path) and, for a `check` and a `real` run, the `codes` and the `lines` that say them. The
designer's tests hold the cases against `impactOf`. The server shows the same codes with the
same words.

`flows/impact.flow.yaml` has one step of each kind. It is outside `repo/`, so the exchanges never
see it.

## `effect.json`

The effect model: what is known of each device's effect after a run, apart from what its steps
reported to Ansible (`hostEffects` in `@ansible-flow/core/run/effect`). `codes` lists its codes
in order with the words a person reads: `verified`, `none expected` and `unknown`. Every case
runs `flow` (`flows/effect.flow.yaml`) in a `mode` (`check` or `real`). Its `summary` is the
run's summary with steps named by key (`nodes`, `changed`, `skipped`, `timings`): a replay puts
the flow's node ids in their place. `host` is the host's outcome, its `step` by key, and
`effect` is what the host reads. The designer's tests hold the cases against `hostEffects`; the
server replays them. The cases are runs that did not record their hosts' work (`RunSummary.work`), as
older runs: they are read from the ports the hosts left by.
