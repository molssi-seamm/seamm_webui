import { sortEntries } from './fileTreeUtils'
import { useJobFolder } from './jobFolder'

// Shown on hovering over a file or folder read from a loop's zip
const ARCHIVED = "Archived in the loop's seamm_iterations.zip"

interface FolderViewProps {
  jobId: string
  // The folder, relative to the job's directory ("" for the job's own)
  path: string
  selected: string | null
  onSelect: (path: string) => void
  // Folders start closed (a large job has hundreds of step folders, and a
  // long loop thousands of iterations), so the user drills down level by
  // level. The open set is owned by the caller rather than left to each
  // <details> element, so it survives the Files/Tasks tab switch and so
  // "Close all" can reset it.
  openDirs: Set<string>
  onToggleDir: (path: string, open: boolean) => void
}

// One folder of the job's file tree. It is read from the backend only when it
// is shown -- the job's own folder at once, every other folder when it is
// opened -- so a job with hundreds of thousands of files opens as fast as a
// small one.
export function FolderView({ jobId, path, selected, onSelect, openDirs, onToggleDir }: FolderViewProps) {
  const folder = useJobFolder(jobId, path)

  const listStyle = {
    listStyle: 'none',
    paddingLeft: '1.25em',
    margin: 0,
    fontFamily: 'var(--mono)',
    fontSize: '14px',
    textAlign: 'left' as const,
  }

  if (folder.isLoading)
    return (
      <ul style={listStyle}>
        <li style={{ color: '#666' }}>Loading…</li>
      </ul>
    )
  if (folder.error)
    return (
      <ul style={listStyle}>
        <li>Error: {(folder.error as Error).message}</li>
      </ul>
    )
  if (!folder.data) return null

  const entries = sortEntries(folder.data.entries)
  return (
    <ul style={listStyle}>
      {entries.map((entry) => {
        if (entry.type === 'file') {
          return (
            <li key={entry.path}>
              <button
                onClick={() => onSelect(entry.path)}
                title={entry.archived ? ARCHIVED : undefined}
                style={{
                  background: 'none',
                  border: 'none',
                  cursor: 'pointer',
                  padding: '2px 0',
                  textAlign: 'left',
                  width: '100%',
                  fontFamily: 'inherit',
                  fontSize: 'inherit',
                  color: selected === entry.path ? 'var(--accent)' : 'inherit',
                  fontWeight: selected === entry.path ? 'bold' : 'normal',
                }}
              >
                {entry.name}
              </button>
            </li>
          )
        }
        const isOpen = openDirs.has(entry.path)
        return (
          <li key={entry.path}>
            <details
              open={isOpen}
              onToggle={(e) => {
                // Also fires when React itself sets `open` (e.g. Close
                // all); only report real changes, so that is a no-op.
                const nowOpen = e.currentTarget.open
                if (nowOpen !== isOpen) onToggleDir(entry.path, nowOpen)
              }}
            >
              <summary
                style={{ cursor: 'pointer', padding: '2px 0' }}
                title={entry.archived ? ARCHIVED : undefined}
              >
                {entry.name}
              </summary>
              {/* Read and rendered only while open */}
              {isOpen && (
                <FolderView
                  jobId={jobId}
                  path={entry.path}
                  selected={selected}
                  onSelect={onSelect}
                  openDirs={openDirs}
                  onToggleDir={onToggleDir}
                />
              )}
            </details>
          </li>
        )
      })}
      {folder.data.truncated && (
        <li style={{ color: '#666', padding: '2px 0' }}>
          … more entries than can be shown; these are the first{' '}
          {folder.data.entries.length.toLocaleString()} by name.
        </li>
      )}
    </ul>
  )
}
