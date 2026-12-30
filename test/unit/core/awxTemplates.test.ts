// AFD-396: the AWX core for a server's import, against recorded answers (test/fixtures/awx/
// templates): the API found on AAP 2.5 (/api/controller/v2/), the templates a page at a time with
// schedule counts, each template's schedules as cron or the reason not, and its launch settings
// (inventory, credentials, limit, start values without secrets, image), from the API and from an
// export file alike.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { allTemplates, findApiBase, listTemplates, onApiBase } from '../../../src/core/awx/api';
import { commitLine, launchSettingsOf } from '../../../src/core/awx/launch';
import {
  scheduleFromRrule,
  schedulesFromApi,
  schedulesFromExport,
} from '../../../src/core/awx/schedules';
import {
  type AwxExport,
  type AwxReader,
  jobTemplateFromApi,
  jobTemplateFromExport,
  workflowFromExport,
} from '../../../src/core/awx/workflow';

const DIR = join(__dirname, '../../fixtures/awx/templates');
const api = JSON.parse(readFileSync(join(DIR, 'aap-api.json'), 'utf8')) as Record<string, unknown>;
const exported = JSON.parse(readFileSync(join(DIR, 'export.json'), 'utf8')) as AwxExport;

/** AWX as recorded; a path it was not asked for is a 404, as the gateway answers. */
function reader(answers: Record<string, unknown>, asked: string[] = []): AwxReader {
  const answer = (path: string) => {
    asked.push(path);
    if (!(path in answers)) throw new Error(`AWX GET ${path} failed (404): Not found`);
    return structuredClone(answers[path]);
  };
  return {
    get: async <T>(path: string) => answer(path) as T,
    all: async <T>(path: string) => answer(path) as T[],
  };
}

describe('the API base', () => {
  it('AAP 2.5: /api/v2/ answers with a web page, the controller path with a ping', async () => {
    expect(await findApiBase(reader(api))).toEqual({
      base: '/api/controller/v2/',
      version: '4.6.7',
    });
  });

  it('AWX answers at /api/v2/ and is not asked twice', async () => {
    const asked: string[] = [];
    const awx = reader({ '/api/v2/ping/': { version: '24.6.1' } }, asked);
    expect(await findApiBase(awx)).toEqual({ base: '/api/v2/', version: '24.6.1' });
    expect(asked).toEqual(['/api/v2/ping/']);
    expect(onApiBase(awx, '/api/v2/')).toBe(awx);
  });

  it('neither answers: both are named', async () => {
    await expect(findApiBase(reader({}))).rejects.toThrow(
      /No AWX API answered \(\/api\/v2\/: .*404.*; \/api\/controller\/v2\/: .*404/,
    );
  });
});

describe('listTemplates', () => {
  const aap = onApiBase(reader(api), '/api/controller/v2/');

  it('a page of job and workflow templates by name, with surveys, steps and schedule counts', async () => {
    const page = await listTemplates(aap, { pageSize: 2 });
    expect(page).toEqual({
      count: 3,
      page: 1,
      next: 2,
      templates: [
        {
          kind: 'workflow',
          id: 31,
          name: 'Edge upgrade',
          description: 'Upgrade the edge switches in one window',
          survey: true,
          schedules: 1,
          steps: 4,
        },
        {
          kind: 'job',
          id: 7,
          name: 'Firewall baseline',
          playbook: 'playbooks/fw-baseline.yml',
          survey: false,
          schedules: 2,
        },
      ],
    });
    const last = await listTemplates(aap, { pageSize: 2, page: 2 });
    expect(last.next).toBeUndefined();
    expect(last.templates.map((t) => t.name)).toEqual(['NTP check']);
  });

  it('search asks AWX', async () => {
    const page = await listTemplates(aap, { search: 'firewall', steps: false });
    expect(page.templates.map((t) => t.id)).toEqual([7]);
  });

  it('every page, for a pick that shows them all', async () => {
    const all = await allTemplates(aap, { pageSize: 2, steps: false });
    expect(all.map((t) => [t.kind, t.name])).toEqual([
      ['workflow', 'Edge upgrade'],
      ['job', 'Firewall baseline'],
      ['job', 'NTP check'],
    ]);
  });
});

describe('scheduleFromRrule', () => {
  const cron = (rrule: string) => {
    const w = scheduleFromRrule(rrule);
    return 'cron' in w ? `${w.cron} ${w.timezone}` : 'once' in w ? `once ${w.at}` : w.unsupported;
  };
  const at = 'DTSTART;TZID=Europe/Berlin:20261201T020000';

  it('says what cron can say, in the rule time zone', () => {
    expect(scheduleFromRrule(`${at} RRULE:INTERVAL=1;FREQ=DAILY`)).toEqual({
      cron: '0 2 * * *',
      timezone: 'Europe/Berlin',
      start: '2026-12-01T02:00:00',
    });
    // 2026-12-01 is a Tuesday.
    expect(cron(`${at} RRULE:FREQ=WEEKLY`)).toBe('0 2 * * 2 Europe/Berlin');
    expect(cron(`${at} RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR`)).toBe('0 2 * * 1,3,5 Europe/Berlin');
    expect(cron(`${at} RRULE:FREQ=MONTHLY;BYMONTHDAY=1,15`)).toBe('0 2 1,15 * * Europe/Berlin');
    expect(cron(`${at} RRULE:FREQ=MONTHLY`)).toBe('0 2 1 * * Europe/Berlin');
    expect(cron(`${at} RRULE:FREQ=YEARLY`)).toBe('0 2 1 12 * Europe/Berlin');
    expect(cron(`${at} RRULE:FREQ=HOURLY;INTERVAL=6`)).toBe('0 2-23/6 * * * Europe/Berlin');
    expect(cron('DTSTART:20261201T000500Z RRULE:FREQ=MINUTELY;INTERVAL=15')).toBe(
      '5-59/15 * * * * UTC',
    );
    expect(cron(`${at} RRULE:FREQ=DAILY;BYHOUR=2,14;BYMINUTE=30`)).toBe(
      '30 2,14 * * * Europe/Berlin',
    );
  });

  it('one run: AWX writes it as COUNT=1', () => {
    expect(
      scheduleFromRrule('DTSTART:20261205T230000Z RRULE:FREQ=MINUTELY;INTERVAL=1;COUNT=1'),
    ).toEqual({ once: true, at: '2026-12-05T23:00:00', timezone: 'UTC' });
  });

  it('never guesses: what cron cannot say exactly is unsupported, with the reason', () => {
    expect(cron(`${at} RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=TU`)).toBe(
      'every 2 weeks: cron cannot say it exactly',
    );
    expect(cron(`${at} RRULE:FREQ=MONTHLY;INTERVAL=3`)).toBe(
      'every 3 months: cron cannot say it exactly',
    );
    expect(cron(`${at} RRULE:FREQ=MONTHLY;BYDAY=TU;BYSETPOS=2`)).toBe('cron cannot say BYSETPOS');
    expect(cron(`${at} RRULE:FREQ=MONTHLY;BYDAY=2TU`)).toBe(
      'cron cannot say the nth weekday (2TU)',
    );
    expect(cron(`${at} RRULE:FREQ=DAILY;COUNT=10`)).toBe('it ends after 10 runs');
    expect(cron(`${at} RRULE:FREQ=DAILY;UNTIL=20270101T000000Z`)).toBe(
      'it ends on 20270101T000000Z',
    );
    expect(cron(`${at} RRULE:FREQ=DAILY;INTERVAL=2`)).toBe(
      'every 2 days: cron cannot say it exactly',
    );
    expect(cron(`${at} RRULE:FREQ=MINUTELY;INTERVAL=7`)).toBe(
      'every 7 minutes: cron cannot say it exactly',
    );
    expect(cron(`${at} RRULE:FREQ=MONTHLY;BYDAY=MO;BYMONTHDAY=1`)).toBe(
      'it names days of the week and of the month both',
    );
    expect(cron(`${at} RRULE:FREQ=DAILY EXDATE:20261225T020000`)).toMatch(/EXDATE/);
    expect(cron('RRULE:FREQ=DAILY')).toBe('it has no start (DTSTART)');
  });
});

describe('schedules and launch settings: the API and an export file alike', () => {
  const aap = onApiBase(reader(api), '/api/controller/v2/');

  it('schedules, with their own variables without secrets', async () => {
    const fromApi = await schedulesFromApi(aap, 'job', 7);
    const fromFile = schedulesFromExport(exported, 'Firewall baseline', 'job');
    expect(fromApi).toEqual(fromFile);
    expect(fromApi).toEqual([
      {
        name: 'Nightly',
        description: 'Every night',
        enabled: true,
        rrule: 'DTSTART;TZID=Europe/Berlin:20261201T020000 RRULE:INTERVAL=1;FREQ=DAILY',
        when: { cron: '0 2 * * *', timezone: 'Europe/Berlin', start: '2026-12-01T02:00:00' },
        extraVars: { dry_run: true },
        secretVars: ['enable_secret'],
        limit: 'fw-01',
      },
      {
        name: 'Second Tuesday',
        enabled: false,
        rrule:
          'DTSTART;TZID=Europe/Berlin:20261208T220000 RRULE:INTERVAL=1;FREQ=MONTHLY;BYDAY=TU;BYSETPOS=2',
        when: { unsupported: 'cron cannot say BYSETPOS' },
      },
    ]);
    // The file's own schedules list, naming a workflow.
    expect(schedulesFromExport(exported, 'Edge upgrade', 'workflow').map((s) => s.when)).toEqual([
      { once: true, at: '2026-12-05T23:00:00', timezone: 'UTC' },
    ]);
    expect(schedulesFromExport(exported, 'Edge upgrade', 'job')).toEqual([]);
  });

  it('AFS-569: what a schedule sets for its runs in place of the template', () => {
    const own = (set: object) => {
      const file = structuredClone(exported) as unknown as { schedules: object[] };
      file.schedules = [
        {
          name: 'Own',
          rrule: 'DTSTART:20270101T020000Z RRULE:FREQ=DAILY;INTERVAL=1',
          unified_job_template: { name: 'Edge upgrade', type: 'workflow_job_template' },
          ...set,
        },
      ];
      return schedulesFromExport(file as never, 'Edge upgrade', 'workflow').find(
        (s) => s.name === 'Own',
      )?.own;
    };
    expect(own({ job_type: null, job_tags: '', skip_tags: null, inventory: null })).toBeUndefined();
    expect(own({ job_type: 'check' })).toEqual({ jobType: 'check' });
    expect(
      own({
        job_tags: 'pre',
        skip_tags: 'reload',
        inventory: { name: 'Lab', type: 'inventory' },
        scm_branch: 'next',
        execution_environment: 4,
        diff_mode: true,
        verbosity: 2,
      }),
    ).toEqual({
      tags: 'pre',
      skipTags: 'reload',
      inventory: 'Lab',
      branch: 'next',
      environment: '#4',
      other: ['diff mode on', 'verbosity 2'],
    });
    // The API gives the number, and the name in summary_fields.
    expect(own({ inventory: 5, summary_fields: { inventory: { name: 'Lab' } } })).toEqual({
      inventory: 'Lab',
    });
  });

  it('launch settings: inventory, credentials, limit, start values without secrets, image', async () => {
    const fromApi = launchSettingsOf(await jobTemplateFromApi(aap, 7));
    const fromFile = launchSettingsOf(jobTemplateFromExport(exported, 'Firewall baseline'));
    expect(fromApi).toEqual(fromFile);
    expect(fromApi).toEqual({
      inventory: 'Lab firewalls',
      credentials: [
        { name: 'Firewall SSH', type: 'ssh' },
        { name: 'Lab vault', type: 'vault' },
      ],
      limit: 'fw-01,fw-02',
      extraVars: { ntp_server: '192.0.2.123', banner: 'Authorized use only' },
      secretVars: ['admin_password', 'snmp_token'],
      executionEnvironment: 'Network EE',
      image: 'registry.example.com/ee/network:2.19',
      notes: ['Left out of the start values, as secret-looking: admin_password, snmp_token.'],
    });
    expect(JSON.stringify(fromApi)).not.toMatch(/encrypted|abc/);
  });

  it('a workflow: its inventory and limit; an image it does not name is said', () => {
    const wf = launchSettingsOf(workflowFromExport(exported, 'Edge upgrade'));
    expect(wf).toMatchObject({
      inventory: 'Edge switches',
      limit: 'edge',
      credentials: [],
      extraVars: { site: 'edge-lab' },
      secretVars: [],
    });
    expect(wf.image).toBeUndefined();
  });

  it('an export without the image of its environment: the name, and a note', () => {
    const { execution_environments: _, ...bare } = exported;
    const s = launchSettingsOf(jobTemplateFromExport(bare, 'Firewall baseline'));
    expect(s.executionEnvironment).toBe('Network EE');
    expect(s.image).toBeUndefined();
    expect(s.notes).toContain(
      'The image of the execution environment Network EE is not known here.',
    );
  });
});

describe('AFD-405: the Launch in AWX confirmation on the commit AWX runs', () => {
  it('asks for a push only when something is not pushed', () => {
    const at = { commit: '7e0c39e', dirty: [] as string[] };
    // AFD-406: AWX's project may use another remote: no promise that it runs this commit.
    expect(commitLine({ ...at, ahead: 0 })).toBe(
      "Commit: 7e0c39e. Pushed to its upstream: AWX runs what its project's remote has.",
    );
    expect(commitLine({ ...at, ahead: 2 })).toMatch(/Push it so AWX runs/);
    expect(commitLine({ ...at, dirty: ['flows/a.flow.yaml'] })).toMatch(/^Uncommitted changes/);
    // Git does not say: the old advice stays.
    expect(commitLine(at)).toMatch(/Push it so AWX runs the same code/);
    expect(commitLine(undefined)).toMatch(/^Commit: unknown/);
  });
});
