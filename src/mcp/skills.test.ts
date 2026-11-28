import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SkillsExtension } from '@modelcontextprotocol/server/ext/skills';
import { nodeSkillFiles } from '@modelcontextprotocol/server/ext/skills/node';
import { tempDir } from '../../test/helpers/backlog.ts';
import { ALL_STATES } from '../core/state.ts';
import { toolsFor } from '../tools/catalog.ts';
import { loadBackeSkill, onlySkill, packageRoot, SKILL_NAME, SKILL_URI } from './skills.ts';

const root = packageRoot(import.meta.url);
const skillsDir = join(root, 'skills');

async function skillRoot(skills: Record<string, string>): Promise<string> {
  const dir = await tempDir();
  for (const [name, text] of Object.entries(skills)) {
    await mkdir(join(dir, name), { recursive: true });
    await writeFile(join(dir, name, 'SKILL.md'), text);
  }
  return dir;
}

const skillText = (name: string) =>
  `---\nname: ${name}\ndescription: Test skill ${name}\n---\nBody\n`;

test('packageRoot finds the folder of package.json above a module', async () => {
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  expect(pkg.name).toBe('@spearwolf/backe');
});

test('the packaged skill loads under strict without a warning', async () => {
  const warnings: unknown[] = [];
  const catalog = await SkillsExtension.load(onlySkill(nodeSkillFiles(skillsDir), SKILL_NAME), {
    strict: true,
    onWarning: (w) => warnings.push(w),
  });
  expect(catalog.entries.map((e) => e.uri)).toEqual([SKILL_URI]);
  expect(catalog.entries[0]?.frontmatter).toMatchObject({ name: 'backe' });
  expect(warnings).toEqual([]);
});

test('only the skill backe is served, other skills in the folder stay out', async () => {
  const dir = await skillRoot({
    backe: skillText('backe'),
    'backstube-worker': skillText('backstube-worker'),
  });
  const lines: string[] = [];
  const catalog = await loadBackeSkill(dir, (s) => lines.push(s));
  expect(catalog?.entries.map((e) => e.uri)).toEqual([SKILL_URI]);
  expect(lines).toEqual([]);
});

test('reads outside the skill folder are refused', async () => {
  const dir = await skillRoot({ backe: skillText('backe'), other: skillText('other') });
  const files = onlySkill(nodeSkillFiles(dir), SKILL_NAME);
  await expect(files.read('other/SKILL.md')).rejects.toThrow("outside the skill 'backe'");
  await expect(files.list('other')).rejects.toThrow("outside the skill 'backe'");
  expect(new TextDecoder().decode(await files.read('backe/SKILL.md'))).toContain('name: backe');
});

test('a missing skill folder reports one line and yields no catalog', async () => {
  const lines: string[] = [];
  const catalog = await loadBackeSkill(join(await tempDir(), 'nope'), (s) => lines.push(s));
  expect(catalog).toBeUndefined();
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(/^backe mcp: skill catalog: .*\n$/s);
});

test('a folder without the skill backe reports that and yields no catalog', async () => {
  const lines: string[] = [];
  const catalog = await loadBackeSkill(await skillRoot({ other: skillText('other') }), (s) =>
    lines.push(s),
  );
  expect(catalog).toBeUndefined();
  expect(lines.at(-1)).toMatch(/^backe mcp: skill catalog: no skill 'backe' in /);
  for (const l of lines) expect(l).toMatch(/^backe mcp: skill catalog: .*\n$/s);
});

test('warnings of the SDK go to the report as lines', async () => {
  // Ein Name, der nicht zum Ordner passt, ist eine Warnung des SDK; der Skill fällt dann weg.
  const lines: string[] = [];
  const catalog = await loadBackeSkill(await skillRoot({ backe: skillText('other') }), (s) =>
    lines.push(s),
  );
  expect(catalog).toBeUndefined();
  expect(lines.length).toBeGreaterThan(0);
  for (const l of lines) expect(l).toMatch(/^backe mcp: skill catalog: .*\n$/s);
});

describe('the skill matches the tool catalog and the state model', () => {
  const text = readFile(join(skillsDir, 'backe', 'SKILL.md'), 'utf8');
  const codeSpans = async () => [...(await text).matchAll(/`([^`\n]+)`/g)].map((m) => m[1] ?? '');

  test('every tool it names is registered for mcp', async () => {
    const tools = new Set(toolsFor('mcp', { allowDelete: false }).map((t) => t.name));
    const nouns = /^(issue|comment|attachment|context|project|sprint|repo|sync)_[a-z_]+$/;
    const named = (await codeSpans()).filter((s) => nouns.test(s) || s === 'batch');
    expect(named.length).toBeGreaterThan(10);
    expect(named.filter((s) => !tools.has(s))).toEqual([]);
  });

  test('every state of the model is named', async () => {
    const spans = new Set(await codeSpans());
    expect(ALL_STATES.filter((s) => !spans.has(s))).toEqual([]);
  });
});
