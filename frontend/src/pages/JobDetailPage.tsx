import { lazy, Suspense, useEffect, useState } from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom'
import { useIsFetching, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  deleteJob,
  fetchJob,
  fetchJobFileContent,
  fetchQueues,
  jobFileDownloadUrl,
  killJob,
  resumeJob,
  syncJobFiles,
  type JobFileContent,
} from '../api'
import { FolderView } from '../FileTree'
import { ancestorDirs, parentDir } from '../fileTreeUtils'
import { useJobFolder } from '../jobFolder'
import { TasksPanel } from '../TasksPanel'
import { TrjTable } from '../TrjTable'
import { parseTrj } from '../trjParse'
import { ResizableSplit } from '../ResizableSplit'

// Statuses seamm_jobserver will still act on a kill request for -- matches
// the backend's own KILLABLE_STATUSES (routers/jobs.py). A job in any
// other status is either not running under a jobserver in a way that
// matters yet, or already done.
const KILLABLE_STATUSES = new Set(['submitted', 'running'])

// Statuses a job can be resumed from -- matches the backend's
// RESUMABLE_STATUSES (routers/jobs.py): it stopped without finishing.
const RESUMABLE_STATUSES = new Set(['killed', 'error', 'startup error'])

// Tables (CSV, LAMMPS .trj) can have millions of rows: show the first few
// thousand, or the last few hundred to follow a run as it goes
const HEAD_ROWS = 3000
const TAIL_ROWS = 300

// Lazy-loaded: NGL pulls in three.js and adds well over 1MB to the bundle,
// and Plotly is similarly heavy. Loading either eagerly would undercut the
// entire point of this rewrite (performance) for every user, even those who
// never open a structure file or a graph. CsvTable (PapaParse) is small but
// lazy-loaded too for consistency -- keeps the main bundle to just what
// every user actually needs.
const StructureViewer = lazy(() =>
  import('../StructureViewer').then((m) => ({ default: m.StructureViewer })),
)
const GraphViewer = lazy(() =>
  import('../GraphViewer').then((m) => ({ default: m.GraphViewer })),
)
const CsvTable = lazy(() => import('../CsvTable').then((m) => ({ default: m.CsvTable })))

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

// Extensions NGL can render as a 3D structure -- matches the old
// dashboard's contentFunctions mapping in job_report.js (loadStructure).
// "cube" (volumetric/orbital data) is a separate, more complex viewer, not
// included here.
const STRUCTURE_EXTENSIONS = new Set(['cif', 'mmcif', 'pdb', 'sdf'])

function getExtension(path: string): string {
  const idx = path.lastIndexOf('.')
  return idx === -1 ? '' : path.slice(idx + 1).toLowerCase()
}

// Not a real file path -- picking it selects the "Description" pseudo-entry
// so the job description renders in the same main-viewport pane a file's
// contents would, instead of taking up a row in the metadata block above.
const DESCRIPTION_SENTINEL = ' description'

// File-content viewer: tree on the left, content on the right, matching the
// old dashboard's two-pane layout (its job_report.js). Plain text/logs, 3D
// structures (cif/mmcif/pdb/sdf, via NGL), CSV (-> table), and .graph
// (-> Plotly) are covered -- only .flow -> flowchart-diagram rendering
// remains a deliberate, separate follow-up.
//
// `selected` is lifted up to JobDetailPage (rather than owned here) so the
// header's Description button can point this pane at the description text
// the same way clicking a tree entry points it at a file.
//
// Fills 100% of its allotted height (set by the JobDetailPage flex layout,
// which itself is pinned to the viewport height) rather than a fixed vh
// value, so the whole page never scrolls -- only the tree on the left and
// the content on the right scroll independently, and the structure/graph
// viewers are sized to fit rather than overflowing.
function FileViewer({
  jobId,
  description,
  selected,
  onSelect,
  openDirs,
  onToggleDir,
  onCloseAllDirs,
  isRemote,
}: {
  jobId: string
  description: string
  selected: string | null
  onSelect: (path: string) => void
  // Which tree folders are open -- lifted to JobDetailPage alongside
  // `selected`, so it survives switching to the Tasks tab and back.
  openDirs: Set<string>
  onToggleDir: (path: string, open: boolean) => void
  onCloseAllDirs: () => void
  // True once we know this job is routed to a transport=ssh queue (see
  // JobDetailPage) -- gates the auto-sync-on-open below and the "syncing
  // from cluster" note, purely to skip an unnecessary request for the
  // (much more common) local-job case. The backend endpoint itself is
  // safe to call unconditionally -- it no-ops for anything not remote --
  // so this is an optimization, not a correctness requirement.
  isRemote: boolean
}) {
  // The job's own folder; every other folder is read by the tree when it is
  // opened (FolderView), so a job of hundreds of thousands of files opens at once
  const root = useJobFolder(jobId, '')
  const queryClient = useQueryClient()
  // Re-reads every folder that is open (inactive ones when next shown)
  const refreshFolders = () => queryClient.invalidateQueries({ queryKey: ['job-dir', jobId] })

  // Pulls a still-running remote job's files back on demand (see
  // routers/jobs.py's sync_job_files -- reuses the same seamm_scheduler.stage
  // machinery seamm_jobserver itself uses at job-terminal time, just
  // triggered here instead of waiting for the job to finish). Fired once
  // when we learn the job is remote (below) and again from the manual
  // Refresh button -- both paths only refetch the file tree/content if a
  // real sync happened (`synced: true`), so a local job's Refresh button
  // behaves exactly as it did before this existed.
  const syncMutation = useMutation({ mutationFn: () => syncJobFiles(jobId) })

  useEffect(() => {
    if (!isRemote) return
    syncMutation.mutate(undefined, {
      onSuccess: (result) => {
        if (result.synced) refreshFolders()
      },
    })
    // Only re-run if the job (or its remote-ness) changes -- not on every
    // render, and not keyed to `files`/`syncMutation` themselves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId, isRemote])

  const isDescription = selected === DESCRIPTION_SENTINEL
  const selectedExt = selected && !isDescription ? getExtension(selected) : null
  const isStructure = !!selectedExt && STRUCTURE_EXTENSIONS.has(selectedExt)
  const isCsv = selectedExt === 'csv'
  const isTrj = selectedExt === 'trj'
  const isTable = isCsv || isTrj
  const isGraph = selectedExt === 'graph'

  // For a table: its head, or its tail -- for the file it was asked for, so
  // that another file opens at its head
  const [tailOf, setTailOf] = useState<string | null>(null)
  const tail = isTable && tailOf === selected
  const setTail = (on: boolean) => setTailOf(on ? selected : null)

  // The header lines to keep with the tail: CSV's one, or as many as the head
  // of the .trj has, which has been read before the tail is asked for
  function headerLinesOf(): number {
    if (isCsv) return 1
    const head = queryClient.getQueryData<JobFileContent>([
      'job-file-content',
      jobId,
      selected,
      'head',
    ])
    return (head?.content && parseTrj(head.content)?.headerLines) || 2
  }

  const content = useQuery({
    queryKey: ['job-file-content', jobId, selected, isTable ? (tail ? 'tail' : 'head') : 'all'],
    queryFn: () =>
      fetchJobFileContent(
        jobId,
        selected!,
        isTable
          ? tail
            ? { lines: TAIL_ROWS, end: true, headerLines: headerLinesOf() }
            : { lines: HEAD_ROWS }
          : undefined,
      ),
    enabled: !!selected && !isDescription && !isStructure,
  })

  // The selected file's folder (already read if it was picked in the tree)
  const parentFolder = useJobFolder(
    jobId,
    selected && !isDescription ? parentDir(selected) : '',
    !!selected && !isDescription,
  )

  const parsedTrj =
    isTrj && content.data && content.data.content !== null ? parseTrj(content.data.content) : null

  // Structures load straight from the download URL inside StructureViewer,
  // not through react-query, so there's nothing there to refetch --
  // instead bump a key to force it to remount and re-fetch the file itself.
  const [structureRefreshKey, setStructureRefreshKey] = useState(0)
  const foldersFetching = useIsFetching({ queryKey: ['job-dir', jobId] }) > 0
  const isRefreshing = content.isFetching || foldersFetching || syncMutation.isPending

  // For a remote job, pull its files back first (synchronously, from this
  // button's point of view) before refetching -- for a local job,
  // syncJobFiles no-ops quickly and this behaves exactly as it always
  // did. Always refetches afterward regardless of whether the sync itself
  // found anything new, matching the button's prior (pre-sync) behavior.
  function handleRefresh() {
    if (isRemote) {
      syncMutation.mutate(undefined, {
        onSettled: () => {
          refreshFolders()
          content.refetch()
          setStructureRefreshKey((k) => k + 1)
        },
      })
    } else {
      refreshFolders()
      content.refetch()
      setStructureRefreshKey((k) => k + 1)
    }
  }

  if (root.isLoading) return <p>Loading files…</p>
  if (root.error) return <p>Error loading files: {(root.error as Error).message}</p>
  if (!root.data) return null

  const hasDirs = root.data.entries.some((entry) => entry.type === 'dir')
  // The selected file's size, from its folder's listing
  const selectedFile = parentFolder.data?.entries.find((e) => e.path === selected)

  return (
    <ResizableSplit
      left={
        <div
          style={{
            height: '100%',
            overflow: 'auto',
            border: '1px solid var(--border)',
            padding: '0.5em',
            boxSizing: 'border-box',
          }}
        >
          {hasDirs && (
            // Sticky, so it stays in reach after scrolling down a long tree
            // -- which is exactly when it is wanted.
            <div
              style={{
                position: 'sticky',
                top: '-0.5em',
                margin: '-0.5em 0 0',
                padding: '0.5em 0 0.25em',
                background: 'var(--bg)',
                zIndex: 1,
              }}
            >
              <button
                type="button"
                onClick={onCloseAllDirs}
                disabled={openDirs.size === 0}
                title="Collapse every open folder"
              >
                Close all folders
              </button>
            </div>
          )}
          <FolderView
            jobId={jobId}
            path=""
            selected={isDescription ? null : selected}
            onSelect={onSelect}
            openDirs={openDirs}
            onToggleDir={onToggleDir}
          />
        </div>
      }
      right={
        <div style={{ height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
          {!selected && <p>Select a file to view its contents.</p>}
          {isDescription && (
            <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
              <h3 style={{ marginTop: 0 }}>Description</h3>
              <p style={{ whiteSpace: 'pre-wrap' }}>{description}</p>
            </div>
          )}
          {selected && !isDescription && (
            <>
              <p style={{ flexShrink: 0 }}>
                <strong>{selected}</strong>
                {selectedFile?.size != null && <> ({formatSize(selectedFile.size)})</>} —{' '}
                <a href={jobFileDownloadUrl(jobId, selected)}>Download</a> —{' '}
                <button onClick={handleRefresh} disabled={isRefreshing}>
                  {isRefreshing ? 'Refreshing…' : 'Refresh'}
                </button>
              </p>
              <div style={{ flex: 1, minHeight: 0 }}>
                {isStructure && selectedExt && (
                  <Suspense fallback={<p>Loading structure viewer…</p>}>
                    <StructureViewer
                      key={`${selected}-${structureRefreshKey}`}
                      url={jobFileDownloadUrl(jobId, selected)}
                      ext={selectedExt}
                    />
                  </Suspense>
                )}
                {!isStructure && (
                  <>
                    {content.isLoading && <p>Loading…</p>}
                    {content.error && <p>Error: {(content.error as Error).message}</p>}
                    {content.data && content.data.reason === 'binary' && (
                      <p>Binary file — cannot preview. Use the download link above.</p>
                    )}
                    {content.data && content.data.reason === 'too_large' && (
                      <p>
                        File too large to preview ({formatSize(content.data.size)}). Use
                        the download link above.
                      </p>
                    )}
                    {content.data && content.data.content !== null && (isCsv || parsedTrj) && (
                      <div
                        style={{ height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0 }}
                      >
                        {(content.data.truncated || tail) && (
                          <p style={{ flexShrink: 0, margin: '0 0 0.5em' }}>
                            {tail
                              ? `The last ${TAIL_ROWS} rows`
                              : `The first ${HEAD_ROWS.toLocaleString()} lines`}{' '}
                            of {(content.data.total_lines ?? 0).toLocaleString()}.{' '}
                            <button onClick={() => setTail(!tail)}>
                              {tail ? 'Show the first rows' : `Show the last ${TAIL_ROWS} rows`}
                            </button>
                            {tail && ' (Refresh follows a running job.)'}
                          </p>
                        )}
                        <div style={{ flex: 1, minHeight: 0 }}>
                          {isCsv ? (
                            <Suspense fallback={<p>Loading table…</p>}>
                              <CsvTable content={content.data.content} />
                            </Suspense>
                          ) : (
                            parsedTrj && <TrjTable parsed={parsedTrj} />
                          )}
                        </div>
                      </div>
                    )}
                    {content.data && content.data.content !== null && isGraph && (
                      <Suspense fallback={<p>Loading graph…</p>}>
                        <GraphViewer content={content.data.content} />
                      </Suspense>
                    )}
                    {content.data &&
                      content.data.content !== null &&
                      !isCsv &&
                      !parsedTrj &&
                      !isGraph && (
                        <pre
                          style={{
                            height: '100%',
                            margin: 0,
                            overflow: 'auto',
                            border: '1px solid var(--border)',
                            padding: '0.5em',
                            boxSizing: 'border-box',
                          }}
                        >
                          {content.data.content}
                        </pre>
                      )}
                  </>
                )}
              </div>
            </>
          )}
        </div>
      }
    />
  )
}

export function JobDetailPage() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  // react-router gives the initial history entry (e.g. a direct link/reload
  // straight to /jobs/:id) key "default" -- there's nothing to go back to
  // in that case, so fall back to a plain link to the list root instead of
  // navigating out of the app.
  const location = useLocation()
  const canGoBack = location.key !== 'default'
  const [selected, setSelected] = useState<string | null>(null)
  const [openDirs, setOpenDirs] = useState<Set<string>>(() => new Set())
  // Going straight from one job to another reuses this component, so start
  // the new job's tree and viewer fresh instead of carrying the last job's
  // open folders and selected file over. Done during render (React's
  // "adjust state when a prop changes" pattern) rather than in an effect,
  // so the stale path is never fetched against the new job.
  const [shownId, setShownId] = useState(id)
  if (id !== shownId) {
    setShownId(id)
    setSelected(null)
    setOpenDirs(new Set())
  }
  function toggleDir(path: string, open: boolean) {
    setOpenDirs((prev) => {
      const next = new Set(prev)
      if (open) next.add(path)
      else next.delete(path)
      return next
    })
  }
  const [tab, setTab] = useState<'files' | 'tasks'>('files')
  const [confirmKill, setConfirmKill] = useState(false)
  const [confirmResume, setConfirmResume] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [confirmJobId, setConfirmJobId] = useState('')
  const queryClient = useQueryClient()

  const job = useQuery({
    queryKey: ['job', id],
    queryFn: () => fetchJob(id!),
    enabled: !!id,
  })

  // Only used to look up whether this job's queue is transport=ssh
  // (QueueInfo.remote) -- host/remote_root themselves are never exposed.
  // See FileViewer's isRemote prop for what this gates.
  const queues = useQuery({ queryKey: ['queues'], queryFn: fetchQueues })
  const jobQueue = typeof job.data?.parameters.queue === 'string' ? job.data.parameters.queue : null
  const isRemote = !!jobQueue && !!queues.data?.find((q) => q.name === jobQueue)?.remote

  const killMutation = useMutation({
    mutationFn: () => killJob(id!),
    onSuccess: (updated) => {
      queryClient.setQueryData(['job', id], updated)
      queryClient.invalidateQueries({ queryKey: ['jobs'] })
      setConfirmKill(false)
    },
  })

  const resumeMutation = useMutation({
    mutationFn: () => resumeJob(id!),
    onSuccess: (updated) => {
      queryClient.setQueryData(['job', id], updated)
      queryClient.invalidateQueries({ queryKey: ['jobs'] })
      setConfirmResume(false)
    },
  })

  const deleteMutation = useMutation({
    mutationFn: () => deleteJob(id!),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['jobs'] })
      // Same "go back to wherever the list was" behavior as the back
      // link above -- the job is gone, there's nothing to show here now.
      if (canGoBack) navigate(-1)
      else navigate('/')
    },
  })

  if (job.isLoading) return <p>Loading job…</p>
  if (job.error) return <p>Error loading job: {(job.error as Error).message}</p>
  if (!job.data) return null

  const j = job.data

  return (
    // Fills 100% of .app-content's height (a definite value, via the
    // .app-shell/.app-main flex chain in index.css) rather than 100svh --
    // this page must never scroll itself; only the panes below (file tree,
    // file content) do. Using the viewport height directly would overflow
    // below the fold now that the sidebar/top bar also share that height.
    <div
      style={{
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        boxSizing: 'border-box',
        paddingBottom: '1em',
      }}
    >
      <div style={{ flexShrink: 0 }}>
        <p style={{ margin: '1em 0 0' }}>
          {canGoBack ? (
            <a
              href="/"
              onClick={(e) => {
                e.preventDefault()
                navigate(-1)
              }}
            >
              &larr; Back to jobs
            </a>
          ) : (
            <Link to="/">&larr; Back to jobs</Link>
          )}
        </p>
        <h2>
          Job {j.id}: {j.title}
        </h2>
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            columnGap: '2em',
            rowGap: '0.25em',
            margin: '0.5em 0 1em',
            fontSize: '0.95em',
            alignItems: 'baseline',
          }}
        >
          <span>
            <strong>Status:</strong> {j.status}
            {j.status === 'kill' && ' (stop requested, waiting for the jobserver)'}
          </span>
          <span>
            <strong>Projects:</strong> {j.projects.map((p) => p.name).join(', ') || '—'}
          </span>
          {typeof j.parameters.queue === 'string' && (
            <span>
              <strong>Queue:</strong> {j.parameters.queue}
              {isRemote && (
                <span
                  title="This job runs on a remote cluster with no shared filesystem -- its files are pulled back on demand while opening this page or clicking a file's Refresh button."
                  style={{ marginLeft: '0.5em', opacity: 0.75 }}
                >
                  (remote — files sync automatically)
                </span>
              )}
            </span>
          )}
          <span>
            <strong>Submitted:</strong> {j.submitted ?? '—'}
          </span>
          <span>
            <strong>Started:</strong> {j.started ?? '—'}
          </span>
          <span>
            <strong>Finished:</strong> {j.finished ?? '—'}
          </span>
          {j.description.trim() && (
            <button onClick={() => setSelected(DESCRIPTION_SENTINEL)}>Description</button>
          )}
          {KILLABLE_STATUSES.has(j.status) && !confirmKill && (
            <button onClick={() => setConfirmKill(true)}>Kill job&hellip;</button>
          )}
          {confirmKill && (
            <span>
              Stop this job? Its files are kept (unlike deleting its project).{' '}
              <button onClick={() => killMutation.mutate()} disabled={killMutation.isPending}>
                {killMutation.isPending ? 'Requesting…' : 'Yes, kill it'}
              </button>{' '}
              <button onClick={() => setConfirmKill(false)}>Cancel</button>
            </span>
          )}
          {RESUMABLE_STATUSES.has(j.status) && !confirmResume && (
            <button onClick={() => setConfirmResume(true)}>Resume job&hellip;</button>
          )}
          {confirmResume && (
            <span>
              Run this job again, continuing from the last step it completed? The step
              it stopped in runs again from its start.{' '}
              <button onClick={() => resumeMutation.mutate()} disabled={resumeMutation.isPending}>
                {resumeMutation.isPending ? 'Requesting…' : 'Yes, resume it'}
              </button>{' '}
              <button onClick={() => setConfirmResume(false)}>Cancel</button>
            </span>
          )}
          {!confirmDelete && (
            <button onClick={() => setConfirmDelete(true)}>Delete job&hellip;</button>
          )}
        </div>
        {killMutation.isError && <p>Error: {(killMutation.error as Error).message}</p>}
        {resumeMutation.isError && <p>Error: {(resumeMutation.error as Error).message}</p>}
        {confirmDelete && (
          <p style={{ fontSize: '0.95em' }}>
            Permanently delete this job and its files
            {KILLABLE_STATUSES.has(j.status) && (
              <>
                {' '}
                (it's still <strong>{j.status}</strong> — deleting it will also stop it)
              </>
            )}
            ? Type the job ID (<strong>{j.id}</strong>) to confirm:{' '}
            <input
              type="text"
              value={confirmJobId}
              onChange={(e) => setConfirmJobId(e.target.value)}
              style={{ width: '5em' }}
            />{' '}
            <button
              onClick={() => deleteMutation.mutate()}
              disabled={confirmJobId !== String(j.id) || deleteMutation.isPending}
            >
              {deleteMutation.isPending ? 'Deleting…' : 'Permanently delete'}
            </button>{' '}
            <button
              type="button"
              onClick={() => {
                setConfirmDelete(false)
                setConfirmJobId('')
              }}
            >
              Cancel
            </button>
            {deleteMutation.isError && <> Error: {(deleteMutation.error as Error).message}</>}
          </p>
        )}
      </div>
      <div style={{ display: 'flex', gap: 4, margin: '4px 0' }}>
        {(['files', 'tasks'] as const).map((name) => (
          <button
            key={name}
            type="button"
            onClick={() => setTab(name)}
            style={{ fontWeight: tab === name ? 700 : 400 }}
            aria-pressed={tab === name}
          >
            {name === 'files' ? 'Files' : 'Tasks'}
          </button>
        ))}
      </div>
      <div style={{ flex: 1, minHeight: 0 }}>
        {id && tab === 'files' && (
          <FileViewer
            jobId={id}
            description={j.description}
            selected={selected}
            onSelect={setSelected}
            openDirs={openDirs}
            onToggleDir={toggleDir}
            onCloseAllDirs={() => setOpenDirs(new Set())}
            isRemote={isRemote}
          />
        )}
        {id && tab === 'tasks' && (
          <TasksPanel
            jobId={id}
            running={j.status === 'running' || j.status === 'submitted'}
            isRemote={isRemote}
            onOpenFile={(path) => {
              setSelected(path)
              // Folders start closed, so open the ones leading to the
              // file -- otherwise the selection is hidden in the tree.
              setOpenDirs((prev) => new Set([...prev, ...ancestorDirs(path)]))
              setTab('files')
            }}
          />
        )}
      </div>
    </div>
  )
}
