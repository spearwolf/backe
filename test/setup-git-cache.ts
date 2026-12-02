// Der Cache gilt prozessweit; die Test-Helper bauen deterministische Commits, deren IDs sich
// zwischen Tests wiederholen. Jeder Test beginnt deshalb kalt. Dynamisch importiert: Ein
// statischer Import lüde `history.ts` vor dem `vi.mock` einer Testdatei mit dem echten `exec.ts`.
beforeEach(async () => {
  (await import('../src/git/history.ts')).clearGitCache();
});
