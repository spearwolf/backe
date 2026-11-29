import { loopPaths } from './paths.ts';

test('loopPaths liegt unter BACKE_HOME/loop/<backlog>', () => {
  expect(loopPaths({ home: '/h', backeHome: '/b' }, 'acme')).toEqual({
    dir: '/b/loop/acme',
    config: '/b/loop/acme/config.jsonc',
    stateDb: '/b/loop/acme/state.db',
    worktrees: '/b/loop/acme/worktrees',
    scratch: '/b/loop/acme/scratch',
    logs: '/b/loop/acme/logs',
  });
});
