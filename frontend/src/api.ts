// The production build (what seamm_webui actually ships/installs) is
// always served by the same FastAPI process as the API itself -- same
// origin, whatever host/port that process happens to run on (8010, 55155,
// ..., chosen at `seamm-webui` invocation time, not at frontend build
// time). So the default here is deliberately relative ('') rather than
// any hardcoded absolute origin: a hardcoded port baked into the compiled
// bundle would silently break every time the server's port changes --
// exactly what happened when the dev deployment moved from 8010 to 55155
// and the bundle, built once with a fixed .env, kept fetching the dead
// old port no matter what URL the page itself was loaded from.
//
// The one real exception is local frontend development: `npm run dev`
// serves the frontend from Vite's own dev server (localhost:5173) while
// the API runs as a separately-started `seamm-webui` process on a
// different port -- genuinely cross-origin, so that case needs an
// explicit absolute VITE_API_BASE. That's set in `.env.development`
// (Vite-mode-scoped, so `npm run build`'s production bundle never sees
// it and falls through to the relative default here), deliberately using
// `localhost`, not `127.0.0.1`, to match Vite's own dev server URL (also
// `localhost:5173`): both resolve to the same loopback address, but
// browsers treat them as different *sites* for SameSite cookie purposes
// (not just different origins) -- a `SameSite=Lax` session cookie set by
// `127.0.0.1:<port>` would silently never be attached to fetch()/XHR
// calls from a page loaded at `localhost:5173`, since Lax only allows
// cross-*site* requests on top-level navigations, not subresource
// fetches. Same hostname, different port, is same-site regardless of
// SameSite policy, so that pairing is what actually works.
export const API_BASE = import.meta.env.VITE_API_BASE ?? ''

// All requests go through this so the session cookie is always sent.
// 'include' (not just the fetch default of 'same-origin') matters
// specifically for the Vite-dev-server case above, where the frontend and
// API are different origins (same site, different port); harmless and
// unnecessary but not wrong for the normal same-origin production case.
async function apiFetch(path: string, options: RequestInit = {}): Promise<Response> {
  return fetch(`${API_BASE}${path}`, { ...options, credentials: 'include' })
}

export interface Job {
  id: number
  title: string
  status: string
  submitted: string | null
  started: string | null
  finished: string | null
  // seamm_jobserver's multi-queue routing (2026-08-10 campaign) records
  // which queue/cluster a job ran on here (parameters.queue) -- absent for
  // any JobServer instance not using the feature, so callers must treat
  // it as optional. Already present in both the list and detail API
  // responses (JobSchema.dump() includes the raw parameters JSON as-is,
  // not a curated field list), so no backend change was needed to surface
  // it in the frontend.
  parameters: Record<string, unknown>
  // Already present in the list response too (JobSchema.dump() dumps the
  // same shape either way) -- was only declared on JobDetail before the
  // job list's Project column/filter needed it here as well.
  projects: { id: number; name: string }[]
}

export interface JobDetail extends Job {
  description: string
  path: string
}

export interface JobFolderEntry {
  name: string
  // Relative to the job's directory, "/"-separated
  path: string
  type: 'file' | 'dir'
  // null for a folder
  size: number | null
  // In a loop's seamm_iterations.zip rather than on disk
  archived?: boolean
}

export interface JobFolder {
  path: string
  entries: JobFolderEntry[]
  truncated: boolean
}

export interface Project {
  id: number
  name: string
}

export interface ProjectDetail extends Project {
  description: string | null
  path: string | null
  owner: string
  group: string | null
  jobs: number[]
  flowcharts: number[]
}

export interface CurrentUser {
  auth_mode: 'none' | 'local'
  username: string | null
  is_admin: boolean
}

export async function fetchCurrentUser(): Promise<CurrentUser> {
  const res = await apiFetch('/api/auth/me')
  if (!res.ok) throw new Error(`fetching current user failed: ${res.status}`)
  return res.json()
}

export async function login(
  username: string,
  password: string,
): Promise<{ username: string; is_admin: boolean }> {
  const res = await apiFetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  if (!res.ok) {
    const detail = await res.text()
    throw new Error(`login failed: ${res.status} ${detail}`)
  }
  return res.json()
}

export async function logout(): Promise<void> {
  const res = await apiFetch('/api/auth/logout', { method: 'POST' })
  if (!res.ok) throw new Error(`logout failed: ${res.status}`)
}

export async function fetchHealth(): Promise<{ status: string; name: string }> {
  const res = await apiFetch('/api/health')
  if (!res.ok) throw new Error(`health check failed: ${res.status}`)
  return res.json()
}

export interface JobFilters {
  project?: string
  status?: string
  title?: string
  queue?: string
}

export interface JobPage {
  jobs: Job[]
  // Total matching count (before offset/limit), from the X-Total-Count
  // response header -- routers/jobs.py deliberately keeps this out of the
  // JSON body so the body stays a plain array. null if the header is
  // somehow missing (an older backend during a rolling upgrade, say)
  // rather than throwing -- callers that only need "is there a next page"
  // (data.length < pageSize) still work without it; only jump-to-last-page
  // needs a real number.
  total: number | null
}

export async function fetchJobs(
  offset: number,
  limit: number,
  filters: JobFilters = {},
): Promise<JobPage> {
  const params = new URLSearchParams({
    offset: String(offset),
    limit: String(limit),
    // Newest jobs first -- that's what users want to see by default.
    sort_by: 'id',
    order: 'desc',
  })
  if (filters.project) params.set('project', filters.project)
  if (filters.status) params.set('status', filters.status)
  if (filters.title) params.set('title', filters.title)
  if (filters.queue) params.set('queue', filters.queue)
  const res = await apiFetch(`/api/jobs?${params}`)
  if (!res.ok) throw new Error(`fetching jobs failed: ${res.status}`)
  const totalHeader = res.headers.get('X-Total-Count')
  return { jobs: await res.json(), total: totalHeader === null ? null : Number(totalHeader) }
}

// Queues configured for the JobServer paired with this dashboard
// (routers/queues.py) -- read here only to populate the job list's Queue
// filter dropdown with real names; empty (not an error) on any instance
// that hasn't set up multi-queue routing, same as the Queue column already
// showing "--" for jobs with no queue at all.
export interface QueueInfo {
  name: string
  type: string
  default: boolean
  // transport=ssh -- a job routed here runs in a scratch directory on the
  // remote host with no shared filesystem, so its files need syncJobFiles
  // while it's still running (see JobDetailPage). host/remote_root
  // themselves are deliberately never exposed by the backend.
  remote: boolean
}

export async function fetchQueues(): Promise<QueueInfo[]> {
  const res = await apiFetch('/api/queues')
  if (!res.ok) throw new Error(`fetching queues failed: ${res.status}`)
  return res.json()
}

export async function fetchJob(id: number | string): Promise<JobDetail> {
  const res = await apiFetch(`/api/jobs/${id}`)
  if (!res.ok) throw new Error(`fetching job ${id} failed: ${res.status}`)
  return res.json()
}

// Requests that seamm_jobserver stop this job, keeping its files (unlike
// deleteProject, which removes them). Only a request: the returned status
// is "kill", not yet "killed" -- seamm_jobserver polls for "kill" and
// flips it to "killed" itself, out of band.
export async function killJob(id: number | string): Promise<JobDetail> {
  const res = await apiFetch(`/api/jobs/${id}/kill`, { method: 'POST' })
  if (!res.ok) {
    const detail = await res.text()
    throw new Error(`killing job ${id} failed: ${res.status} ${detail}`)
  }
  return res.json()
}

// Requests that seamm_jobserver run a killed or failed job again, continuing
// from its checkpoint. Only a request, like killJob: the job goes back to
// "submitted", and seamm_jobserver starts it, asking the flowchart to resume.
export async function resumeJob(id: number | string): Promise<JobDetail> {
  const res = await apiFetch(`/api/jobs/${id}/resume`, { method: 'POST' })
  if (!res.ok) {
    const detail = await res.text()
    throw new Error(`resuming job ${id} failed: ${res.status} ${detail}`)
  }
  return res.json()
}

export async function deleteJob(id: number | string): Promise<{ deleted: boolean }> {
  const res = await apiFetch(`/api/jobs/${id}`, { method: 'DELETE' })
  if (!res.ok) {
    const detail = await res.text()
    throw new Error(`deleting job ${id} failed: ${res.status} ${detail}`)
  }
  return res.json()
}

export interface BulkKillResult {
  killed: number[]
  skipped: number[]
  not_found: number[]
}

// Bulk version of killJob, for the job list's "Kill selected". Never
// throws over individual jobs that aren't killable (e.g. already
// finished) -- those come back in `skipped`, not as an error.
export async function killJobs(ids: number[]): Promise<BulkKillResult> {
  const res = await apiFetch('/api/jobs/kill', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids }),
  })
  if (!res.ok) {
    const detail = await res.text()
    throw new Error(`killing jobs failed: ${res.status} ${detail}`)
  }
  return res.json()
}

export interface BulkDeleteResult {
  deleted: number[]
  not_found: number[]
}

export async function deleteJobs(ids: number[]): Promise<BulkDeleteResult> {
  const res = await apiFetch('/api/jobs/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids }),
  })
  if (!res.ok) {
    const detail = await res.text()
    throw new Error(`deleting jobs failed: ${res.status} ${detail}`)
  }
  return res.json()
}

export interface JobSyncResult {
  synced: boolean
  reason?: string
}

// Pulls a still-running remote (transport=ssh) job's files back on demand
// -- a no-op (synced: false, never a thrown error) for anything that isn't
// a real remote-ssh job right now, or that was already synced within the
// backend's own throttle window. Safe to call unconditionally (e.g. on
// every JobDetailPage status poll tick) rather than only when the caller
// already knows the job is remote.
export async function syncJobFiles(id: number | string): Promise<JobSyncResult> {
  const res = await apiFetch(`/api/jobs/${id}/sync`, { method: 'POST' })
  if (!res.ok) throw new Error(`syncing files for job ${id} failed: ${res.status}`)
  return res.json()
}

// One folder of the job: its files and subfolders, without looking inside the
// subfolders, so a job with hundreds of thousands of files (a long loop's
// iterations) opens at once. `path` is relative to the job's directory ("" for
// the job's own); `truncated` says there were more entries than the backend
// lists at once.
export async function fetchJobFolder(id: number | string, path: string): Promise<JobFolder> {
  const params = new URLSearchParams({ path })
  const res = await apiFetch(`/api/jobs/${id}/files/dir?${params}`)
  if (!res.ok) throw new Error(`listing folder '${path}' of job ${id} failed: ${res.status}`)
  return res.json()
}

export interface JobTask {
  key: string
  state: string
  attempts: number
  backend: string | null
  id: string | null
  bundle: string | null
  archive: string | null
  reason: string | null
}

export interface JobStepTasks {
  step: string
  counts: Record<string, number>
  tasks: JobTask[]
}

export interface JobIteration {
  name: string
  number?: number
  state: string
  started: string | null
  ended: string | null
  job_out: string
  iteration_out: string
  merged: boolean | null
  failed: boolean | null
}

export interface JobLoop {
  loop: string
  running: boolean
  iterations: JobIteration[]
}

export interface JobTasks {
  steps: JobStepTasks[]
  loops: JobLoop[]
  // Folders of very many subfolders that are not a parallel loop's iterations
  // (a long serial loop), which are not searched for tasks
  not_searched?: { folder: string; subfolders: number }[]
  // The search stopped at the backend's limit on folders read
  truncated?: boolean
  as_of: number
}

// A job's tasks per step and its parallel loops' iterations, read by the
// backend from the task manifests and the iterations' files -- as of now for
// a local job, as of the last sync for a remote one.
export async function fetchJobTasks(id: number | string): Promise<JobTasks> {
  const res = await apiFetch(`/api/jobs/${id}/tasks`)
  if (!res.ok) throw new Error(`fetching tasks for job ${id} failed: ${res.status}`)
  return res.json()
}

export function jobFileDownloadUrl(id: number | string, filename: string): string {
  const params = new URLSearchParams({ filename })
  return `${API_BASE}/api/jobs/${id}/files/download?${params}`
}

export interface JobFileContent {
  content: string | null
  reason: 'binary' | 'too_large' | null
  size: number
  // With a number of lines asked for: the length of the file, and whether
  // part of it was left out
  total_lines?: number
  truncated?: boolean
}

// What part of a long table to fetch: the first ``lines`` lines, or with ``end``
// the first ``headerLines`` (its header) and the last ``lines``.
export interface FilePart {
  lines: number
  end?: boolean
  headerLines?: number
}

export async function fetchJobFileContent(
  id: number | string,
  filename: string,
  part?: FilePart,
): Promise<JobFileContent> {
  const params = new URLSearchParams({ filename })
  if (part) {
    params.set('lines', String(part.lines))
    if (part.end) {
      params.set('end', 'true')
      params.set('header_lines', String(part.headerLines ?? 0))
    }
  }
  const res = await apiFetch(`/api/jobs/${id}/files/content?${params}`)
  if (!res.ok) throw new Error(`fetching content of ${filename} failed: ${res.status}`)
  return res.json()
}

export async function fetchProjects(): Promise<ProjectDetail[]> {
  const res = await apiFetch('/api/projects')
  if (!res.ok) throw new Error(`fetching projects failed: ${res.status}`)
  return res.json()
}

export async function fetchProject(id: number | string): Promise<ProjectDetail> {
  const res = await apiFetch(`/api/projects/${id}`)
  if (!res.ok) throw new Error(`fetching project ${id} failed: ${res.status}`)
  return res.json()
}

export interface ProjectSubmission {
  name: string
  description?: string
}

export async function createProject(payload: ProjectSubmission): Promise<ProjectDetail> {
  const res = await apiFetch('/api/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) {
    const detail = await res.text()
    throw new Error(`creating project failed: ${res.status} ${detail}`)
  }
  return res.json()
}

export async function updateProject(
  id: number | string,
  payload: Partial<ProjectSubmission>,
): Promise<ProjectDetail> {
  const res = await apiFetch(`/api/projects/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) {
    const detail = await res.text()
    throw new Error(`updating project ${id} failed: ${res.status} ${detail}`)
  }
  return res.json()
}

export interface ProjectDeleteResult {
  deleted: boolean
  active_jobs: { id: number; title: string; status: string }[]
}

export async function deleteProject(id: number | string): Promise<ProjectDeleteResult> {
  const res = await apiFetch(`/api/projects/${id}`, { method: 'DELETE' })
  if (!res.ok) {
    const detail = await res.text()
    throw new Error(`deleting project ${id} failed: ${res.status} ${detail}`)
  }
  return res.json()
}

// Unpaginated -- used only to compute an active-job count for the project
// delete confirmation, not for browsing (JobsPage's fetchJobs is the
// paginated one for that). Omitting offset/limit makes the backend return
// every matching job (routers/jobs.py only applies them if given).
export async function fetchAllJobsForProject(project: string): Promise<Job[]> {
  const params = new URLSearchParams({ project })
  const res = await apiFetch(`/api/jobs?${params}`)
  if (!res.ok) throw new Error(`fetching jobs for project ${project} failed: ${res.status}`)
  return res.json()
}

export interface JobSubmission {
  flowchart: string
  project: string
  title: string
  description?: string
}

export async function submitJob(payload: JobSubmission): Promise<JobDetail> {
  const res = await apiFetch('/api/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) {
    const detail = await res.text()
    throw new Error(`submitting job failed: ${res.status} ${detail}`)
  }
  return res.json()
}

// Admin: web equivalent of manage.py's seamm-webui-user CLI
// (routers/admin.py) -- "local"-auth-mode account management, gated
// server-side by the admin role, not just being logged in.
export interface AdminUser {
  username: string
  email: string | null
  first_name: string | null
  last_name: string | null
  roles: string[]
}

export async function fetchAdminUsers(): Promise<AdminUser[]> {
  const res = await apiFetch('/api/admin/users')
  if (!res.ok) throw new Error(`fetching users failed: ${res.status}`)
  return res.json()
}

export interface AdminUserCreate {
  username: string
  password: string
  email?: string
  first_name?: string
  last_name?: string
}

export async function createAdminUser(payload: AdminUserCreate): Promise<AdminUser> {
  const res = await apiFetch('/api/admin/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) {
    const detail = await res.text()
    throw new Error(`creating user failed: ${res.status} ${detail}`)
  }
  return res.json()
}

export async function setAdminUserPassword(username: string, password: string): Promise<void> {
  const res = await apiFetch(`/api/admin/users/${encodeURIComponent(username)}/set-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  })
  if (!res.ok) {
    const detail = await res.text()
    throw new Error(`setting password for ${username} failed: ${res.status} ${detail}`)
  }
}

export async function deleteAdminUser(username: string): Promise<void> {
  const res = await apiFetch(`/api/admin/users/${encodeURIComponent(username)}`, {
    method: 'DELETE',
  })
  if (!res.ok) {
    const detail = await res.text()
    throw new Error(`deleting user ${username} failed: ${res.status} ${detail}`)
  }
}
