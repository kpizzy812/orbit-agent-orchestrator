// The public repository name in ONE place: scripts/public-repo.json (env overrides below).
// Public docs use orbit-agent-orchestrator, ORBIT — Agent Orchestrator, https://github.com/kpizzy812/orbit-agent-orchestrator; the export fills them in.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function publicRepo(root, env = process.env) {
  const base = JSON.parse(readFileSync(join(root, 'scripts/public-repo.json'), 'utf8'));
  const repo = { ...base };
  if (env.PUBLIC_REPO_NAME) repo.name = env.PUBLIC_REPO_NAME;
  if (env.PUBLIC_REPO_OWNER !== undefined) repo.owner = env.PUBLIC_REPO_OWNER;
  if (env.PUBLIC_REPO_TITLE) repo.title = env.PUBLIC_REPO_TITLE;
  if (!/^[a-z0-9][a-z0-9._-]{0,99}$/i.test(repo.name)) throw new Error('Invalid public repo name');
  if (repo.owner && !/^[a-z0-9][a-z0-9-]{0,38}$/i.test(repo.owner)) throw new Error('Invalid public repo owner');
  repo.url = repo.owner ? `https://github.com/${repo.owner}/${repo.name}` : '';
  return repo;
}

export const applyPublicName = {
  text: (text, repo) => text.replaceAll('orbit-agent-orchestrator', repo.name).replaceAll('ORBIT — Agent Orchestrator', repo.title)
    .replaceAll('https://github.com/kpizzy812/orbit-agent-orchestrator', repo.url || `<url of ${repo.name}>`),
  // Without an owner no URL is invented: repository/homepage/bugs are dropped instead of pointing at a wrong repo.
  packageJson(text, repo) {
    const pkg = JSON.parse(text);
    pkg.name = repo.name; pkg.description = repo.description;
    if (repo.url) {
      pkg.repository = { type: 'git', url: `git+${repo.url}.git` };
      pkg.homepage = `${repo.url}#readme`; pkg.bugs = { url: `${repo.url}/issues` };
    } else { delete pkg.repository; delete pkg.homepage; delete pkg.bugs; }
    return JSON.stringify(pkg, null, 2) + '\n';
  },
};
