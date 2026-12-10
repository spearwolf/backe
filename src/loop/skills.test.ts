import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'yaml';
import { tempDir } from '../../test/helpers/backlog.ts';
import { catchErr } from '../../test/helpers/catch.ts';
import { toolsFor } from '../tools/catalog.ts';
import { startPrompt, triagePrompt } from './prompt.ts';
import {
  installSkill,
  LOOP_SKILLS,
  packagedSkillsDir,
  skillStatus,
  skillsDirPath,
  staleSkills,
} from './skills.ts';

const pkg = packagedSkillsDir();

describe('the packaged skills', () => {
  test.each(LOOP_SKILLS)('%s has YAML frontmatter whose name is its folder', async (name) => {
    const text = await readFile(join(pkg, name, 'SKILL.md'), 'utf8');
    const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
    expect(match).not.toBeNull();
    const front = parse(match?.[1] ?? '') as Record<string, unknown>;
    expect(front.name).toBe(name);
    expect(typeof front.description).toBe('string');
  });

  test.each(LOOP_SKILLS)('%s names only tools that backe mcp registers', async (name) => {
    const text = await readFile(join(pkg, name, 'SKILL.md'), 'utf8');
    const tools = new Set(toolsFor('mcp', { allowDelete: false }).map((t) => t.name));
    const nouns = /^(issue|comment|attachment|context|project|sprint|repo|sync)_[a-z_]+$/;
    const named = [...text.matchAll(/`([^`\n]+)`/g)]
      .map((m) => m[1] ?? '')
      .filter((s) => nouns.test(s) || s === 'batch');
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((s) => !tools.has(s))).toEqual([]);
  });

  test('the sprint goal is a source the three contracts load (backstube.md §2.10.4)', async () => {
    const read = (name: string) => readFile(join(pkg, name, 'SKILL.md'), 'utf8');
    const clarify = await read('backstube-clarify');
    expect(clarify).toMatch(/^6\. The goal of the sprint/m);
    for (const name of ['backstube-clarify', 'backstube-triage', 'backstube-worker']) {
      expect(await read(name)).toContain('`sprint_get`');
    }
    // Richtung, kein Auftrag.
    expect(clarify).toContain('never widens the scope of the issue');
  });

  test('the triage escalates an issue that contradicts the sprint goal and proves a sprint answer by slug', async () => {
    const triage = await readFile(join(pkg, 'backstube-triage', 'SKILL.md'), 'utf8');
    const escalate = triage.slice(triage.indexOf('## 5. Always escalate'));
    expect(escalate).toMatch(/asking issue and the sprint goal contradict each other/);
    expect(triage).toContain('(path and section, ADR number, decision ID, sprint slug)');
  });

  test('the worker contract covers phase integrate and the review after it (backstube.md §2.7.3)', async () => {
    const text = await readFile(join(pkg, 'backstube-worker', 'SKILL.md'), 'utf8');
    const headings = [...text.matchAll(/^#+ (.+)$/gm)].map((m) => m[1]);
    expect(headings).toEqual(expect.arrayContaining(['Phase integrate', 'Review after integrate']));
  });

  test('the question contract is pinned by headings (backstube.md §2.10.2, §2.10.4)', async () => {
    const heads = async (name: string) =>
      [...(await readFile(join(pkg, name, 'SKILL.md'), 'utf8')).matchAll(/^#+ (.+)$/gm)].map(
        (m) => m[1],
      );
    const worker = await readFile(join(pkg, 'backstube-worker', 'SKILL.md'), 'utf8');
    expect(await heads('backstube-worker')).toContain('6. Questions');
    expect(worker).toContain('`backstube-clarify`');
    // `from` compares the stored value: an unset property is `null`, never 0.
    expect(worker).not.toContain('from the current value (0');
    expect(await heads('backstube-clarify')).toEqual(
      expect.arrayContaining([
        '1. Sources, searched in this order',
        '2. Decided in advance',
        '3. Always open',
        '4. Record it and object to it',
      ]),
    );
  });

  test('the worker contract is backstube-worker, the prompt loads it by that name', () => {
    expect(LOOP_SKILLS).toEqual([
      'backstube-worker',
      'backstube-clarify',
      'backstube-intake',
      'backstube-triage',
    ]);
  });

  test('the triage contract names its outcomes and the prompt that loads it (backstube.md §2.10.3)', async () => {
    const text = await readFile(join(pkg, 'backstube-triage', 'SKILL.md'), 'utf8');
    expect(triagePrompt({ questions: ['bk-2'], askedBy: 'bk-1', human: 'spw' })).toContain(
      'Load the skill `backstube-triage`.',
    );
    expect(text).toContain('"Backstube triage."');
    for (const word of ['`answered`', '`invalid`', '`escalated`', '`backstube-clarify`']) {
      expect(text).toContain(word);
    }
    // Die Triage schreibt `answered` mit `issue.decide` und liest Optionen aus `decision`.
    for (const word of ['`issue.decide`', '`decision.options`', '`recommended`']) {
      expect(text).toContain(word);
    }
    expect(text).not.toContain('decision.chosen');
    // Mit Triage fragt der Worker die Triage, ohne den Menschen (`rueckfragen.md §2.11.4`).
    const worker = await readFile(join(pkg, 'backstube-worker', 'SKILL.md'), 'utf8');
    expect(worker).toContain('`type: "decision"`');
    expect(worker).toContain('`decision.options`');
    expect(worker).toContain('`decision.own: true`');
    expect(worker).not.toMatch(/kind: "(question|decision)"|decision\.chosen/);
    // Entscheidungen erkennt man am Typ, nie an einer Property.
    for (const name of ['backe', 'backstube-clarify']) {
      const skill = await readFile(join(pkg, name, 'SKILL.md'), 'utf8');
      expect(skill).not.toContain('kind=decision');
    }
  });

  test('the packaged skills include backstube-intake (backstube.md §2.5.4)', async () => {
    expect(LOOP_SKILLS).toContain('backstube-intake');
    const text = await readFile(join(pkg, 'backstube-intake', 'SKILL.md'), 'utf8');
    for (const result of ['`proceed`', '`split`', '`ask`', '`backstube-clarify`']) {
      expect(text).toContain(result);
    }
    expect(text).toContain('"source": "intake"');
  });

  test('the worker contract covers superpowers and names the prompt clauses as startPrompt writes them (backstube.md §2.8)', async () => {
    const text = await readFile(join(pkg, 'backstube-worker', 'SKILL.md'), 'utf8');
    const headings = [...text.matchAll(/^#+ (.+)$/gm)].map((m) => m[1]);
    expect(headings).toEqual(
      expect.arrayContaining([
        'Phase intake',
        'Process choices',
        'Workflow superpowers',
        'Plan or plan set',
        'Plan gate',
        'Proposal',
        'Phase close',
      ]),
    );
    const prompt = startPrompt({
      issue: 'bk-1',
      workflow: 'superpowers',
      mode: 'worktree',
      phase: 'plan',
      skills: ['writing-plans'],
      human: 'spw',
      next: 'build',
      stateAfter: undefined,
      choices: [
        {
          name: 'execution',
          source: 'recommended',
          default: 'subagent',
          values: [
            { key: 'subagent', skills: ['subagent-driven-development'] },
            { key: 'inline', skills: ['executing-plans'] },
          ],
        },
        { name: 'worktree', source: 'fixed', default: 'existing', value: 'existing' },
      ],
      split: { planTasks: 12, parts: 5 },
      gate: 'plan',
    });
    expect(prompt).toContain(', split: at most 12 tasks per plan, at most 5 parts');
    expect(text).toContain(
      '`, split: at most <plan_tasks> tasks per plan, at most <split_parts> parts`',
    );
    expect(prompt).toContain(', gate plan.');
    expect(text).toContain('`, gate plan`');
    expect(prompt).toContain(
      'Process choices: execution recommended, values subagent (subagent-driven-development) / inline (executing-plans), default subagent | worktree = existing (fixed).',
    );
    expect(text).toContain('`Process choices: <entry> | <entry> | …`');
    for (const entry of [
      '`<q> = <v> (issue)`',
      '`<q> = <v> (fixed)`',
      '`<q> recommended, values <values>, default <d>`',
      '`<q> ask, values <values>`',
      '`<v> (<skills>) / <v> (<skills>)`',
      '`, note: <note>`',
    ]) {
      expect(text).toContain(entry);
    }
  });

  test.each(LOOP_SKILLS)('every loop skill ships in the package: %s', async (name) => {
    const text = await readFile(join(pkg, name, 'SKILL.md'), 'utf8');
    expect(text.length).toBeGreaterThan(0);
    const manifest = JSON.parse(await readFile(join(pkg, '..', 'package.json'), 'utf8')) as {
      files: string[];
    };
    expect(manifest.files).toContain('skills');
  });
});

describe('skillStatus', () => {
  test('missing without SKILL.md, ok when byte-identical, outdated otherwise', async () => {
    const dir = join(await tempDir(), 'skills');
    expect(await skillStatus(dir, 'backstube-worker')).toBe('missing');

    await mkdir(join(dir, 'backstube-worker'), { recursive: true });
    expect(await skillStatus(dir, 'backstube-worker')).toBe('missing');

    const packaged = await readFile(join(pkg, 'backstube-worker', 'SKILL.md'));
    await writeFile(join(dir, 'backstube-worker', 'SKILL.md'), packaged);
    expect(await skillStatus(dir, 'backstube-worker')).toBe('ok');

    await writeFile(join(dir, 'backstube-worker', 'SKILL.md'), `${packaged.toString()}\n`);
    expect(await skillStatus(dir, 'backstube-worker')).toBe('outdated');
  });
});

describe('installSkill', () => {
  test('creates the target folder and copies the packaged skill', async () => {
    const dir = join(await tempDir(), 'deep', 'skills');
    await installSkill(dir, 'backstube-worker');
    expect(await readFile(join(dir, 'backstube-worker', 'SKILL.md'))).toEqual(
      await readFile(join(pkg, 'backstube-worker', 'SKILL.md')),
    );
    expect(await skillStatus(dir, 'backstube-worker')).toBe('ok');
  });

  test('copies every file of the skill, also in subfolders, and replaces an old version', async () => {
    const from = await tempDir();
    await mkdir(join(from, 'demo', 'refs'), { recursive: true });
    await writeFile(join(from, 'demo', 'SKILL.md'), '---\nname: demo\n---\nnew\n');
    await writeFile(join(from, 'demo', 'refs', 'more.md'), 'more\n');
    const dir = join(await tempDir(), 'skills');
    await mkdir(join(dir, 'demo'), { recursive: true });
    await writeFile(join(dir, 'demo', 'SKILL.md'), 'old\n');

    expect(await skillStatus(dir, 'demo', from)).toBe('outdated');
    await installSkill(dir, 'demo', from);

    expect(await readFile(join(dir, 'demo', 'SKILL.md'), 'utf8')).toBe(
      '---\nname: demo\n---\nnew\n',
    );
    expect(await readFile(join(dir, 'demo', 'refs', 'more.md'), 'utf8')).toBe('more\n');
    // Keine Temp-Reste des atomaren Schreibens.
    expect((await readdir(join(dir, 'demo'), { recursive: true })).sort()).toEqual([
      'SKILL.md',
      'refs',
      'refs/more.md',
    ]);
    expect(await skillStatus(dir, 'demo', from)).toBe('ok');
  });
});

describe('skillsDirPath', () => {
  test('~/ goes against home, an absolute path stays, relative and ~user are validation', () => {
    expect(skillsDirPath('~/.claude/skills', '/home/u')).toBe('/home/u/.claude/skills');
    expect(skillsDirPath('/opt/skills', '/home/u')).toBe('/opt/skills');
    for (const raw of ['skills', './skills', '~other/skills']) {
      const error = catchErr(() => skillsDirPath(raw, '/home/u'));
      expect(error).toMatchObject({ code: 'validation' });
      expect((error as { hint?: string }).hint).toBeDefined();
    }
  });
});

describe('staleSkills', () => {
  test('splits missing and outdated skills', async () => {
    const dir = join(await tempDir(), 'skills');
    expect(await staleSkills(dir)).toEqual({ missing: [...LOOP_SKILLS], outdated: [] });
    for (const name of LOOP_SKILLS) {
      await mkdir(join(dir, name), { recursive: true });
      await writeFile(join(dir, name, 'SKILL.md'), 'old\n');
    }
    expect(await staleSkills(dir)).toEqual({ missing: [], outdated: [...LOOP_SKILLS] });
  });
});
