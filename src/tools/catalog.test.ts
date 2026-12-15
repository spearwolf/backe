import { SPEC_TOOLS } from '../../test/helpers/tools.ts';
import { TOOLS, toolsFor } from './catalog.ts';

const names = (defs: readonly { name: string }[]) => defs.map((t) => t.name).sort();

test('mcp surface lists exactly the spec tools, issue_delete included', () => {
  expect(names(toolsFor('mcp'))).toEqual([...SPEC_TOOLS].sort());
});

test('ui surface gets issue_delete', () => {
  expect(names(toolsFor('ui'))).toContain('issue_delete');
});

test('ui surface lists the spec tools plus the admin tools', () => {
  const admin = [
    'issue_link',
    'issue_unlink',
    'comment_edit',
    'comment_delete',
    'attachment_rm',
    'project_create',
    'project_mv',
    'project_rm',
    'sprint_create',
    'sprint_update',
    'sprint_close',
    'repo_add',
    'repo_rm',
    'repo_check',
    'user_add',
    'user_create_agent',
    'user_revoke_key',
    'user_rm',
    'loop_pause',
    'loop_resume',
  ];
  expect(names(toolsFor('ui'))).toEqual([...SPEC_TOOLS, ...admin].sort());
});

test('ui-only tools never reach mcp', () => {
  const mcp = names(toolsFor('mcp'));
  for (const t of TOOLS.filter((d) => !d.surfaces.includes('mcp'))) {
    expect(mcp).not.toContain(t.name);
  }
});

test('tool names are unique snake_case', () => {
  const all = TOOLS.map((t) => t.name);
  expect(new Set(all).size).toBe(all.length);
  for (const name of all) expect(name).toMatch(/^[a-z]+(_[a-z]+)*$/);
});
