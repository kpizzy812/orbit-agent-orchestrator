// Points managed worktrees at a throwaway folder for one test. ORBIT_WORKTREES_DIR wins over the legacy
// AGY_WORKTREES_DIR and a shell started by the bot exports both, so overriding only the old name would let
// the test create worktrees in the real folder.
export function useWorktreesRoot(t, dir) {
  const saved = process.env.ORBIT_WORKTREES_DIR;
  process.env.ORBIT_WORKTREES_DIR = dir;
  t.after(() => {
    if (saved === undefined) delete process.env.ORBIT_WORKTREES_DIR;
    else process.env.ORBIT_WORKTREES_DIR = saved;
  });
}
