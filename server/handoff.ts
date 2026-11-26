import { basename, resolve } from 'node:path';
import type { Project } from './projects.ts';

/** "Petite Copro", "petite-copro" and "petite_copro" all read `petitecopro`. */
const loose = (text: string) => text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');

const samePath = (a: string, b: string) => {
  const norm = (p: string) => resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
};

/**
 * The Orchia project Claude named, by id, folder path, name or folder name, the
 * looser spellings only when nothing closer matches. Never guesses between two.
 */
export function findProject(list: Project[], query: string): { project: Project } | { error: string } {
  const q = query.trim();
  const names = () => list.map((p) => `"${p.name}"`).join(', ') || 'none yet';
  if (!q) return { error: `Name the project. Projects in Orchia: ${names()}.` };
  const rounds: ((p: Project) => boolean)[] = [
    (p) => p.id === q,
    (p) => /[\\/]/.test(q) && samePath(p.path, q),
    (p) => p.name.toLowerCase() === q.toLowerCase() || basename(p.path).toLowerCase() === q.toLowerCase(),
    (p) => !!loose(q) && (loose(p.name) === loose(q) || loose(basename(p.path)) === loose(q)),
  ];
  for (const match of rounds) {
    const hits = list.filter(match);
    if (hits.length === 1) return { project: hits[0] };
    if (hits.length > 1) return { error: `"${q}" matches several projects: ${hits.map((p) => `"${p.name}" (${p.path})`).join(', ')}. Use the folder path.` };
  }
  return {
    error: `No project "${q}" in Orchia. Projects in Orchia: ${names()}. If it is another folder, ask the user to add it in Orchia first (Add project in the sidebar).`,
  };
}
