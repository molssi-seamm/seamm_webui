import type { JobFolderEntry } from './api'

// Pure helpers for the job file tree (FolderView in FileTree.tsx), kept out
// of the component module so React fast refresh works for it.

// Files before folders: a SEAMM job's important top-level files (job.out,
// job_data.json, flowchart.flow) live right in the job root, while numbered
// folders (1/, 2/, 3/, ...) are per-step working directories that matter
// less at a glance. Numeric names also sort before letters alphabetically,
// so files-first is what keeps this from looking backwards.
export function sortEntries(entries: JobFolderEntry[]): JobFolderEntry[] {
  return [...entries].sort((a, b) => {
    if (a.type !== b.type) return a.type === 'file' ? -1 : 1
    return a.name.localeCompare(b.name)
  })
}

// The folder a path is in ("" for the job's own) -- e.g. "2/3/step.out" -> "2/3"
export function parentDir(path: string): string {
  const idx = path.lastIndexOf('/')
  return idx === -1 ? '' : path.slice(0, idx)
}

// Every ancestor directory of a file path, shallowest first -- e.g.
// "2/3/step.out" -> ["2", "2/3"]. Used to open the folders leading to a
// file that was picked from outside the tree (the Tasks tab's links).
export function ancestorDirs(path: string): string[] {
  const parts = path.split('/')
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'))
}
