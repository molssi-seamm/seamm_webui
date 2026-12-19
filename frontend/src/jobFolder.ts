import { useQuery } from '@tanstack/react-query'
import { fetchJobFolder } from './api'

// The query key of one folder's listing; the job's whole tree is
// ['job-dir', jobId], so a refresh can invalidate every open folder at once.
export function jobFolderKey(jobId: string, path: string) {
  return ['job-dir', jobId, path]
}

// One folder of the job's tree, shared by every component that shows it
export function useJobFolder(jobId: string, path: string, enabled = true) {
  return useQuery({
    queryKey: jobFolderKey(jobId, path),
    queryFn: () => fetchJobFolder(jobId, path),
    enabled,
  })
}
