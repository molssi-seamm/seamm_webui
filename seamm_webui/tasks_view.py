"""A job's tasks and parallel-loop iterations, read from its files.

Read-only: the task manifests the task layer keeps in each step directory
(``<step>/tasks/manifest.json``), the iterations of parallel loops
(``<loop>/<iteration>/_evaluator/``, each with its ``job_data.json`` and
``checkpoint.json``), and the job's own checkpoint, whose frame for a running
parallel loop says which iterations are merged and which failed. No database.

The job's folder is read through ``seamm_util.job_files``, so the iterations of a
loop archived in its ``seamm_iterations.zip`` are read as if they were on disk.
"""

import json
from pathlib import Path, PurePosixPath
import time

from seamm_util.job_files import JobFolder

#: Task states, in the order the panel lists counts
TASK_STATES = ("queued", "running", "finished", "failed", "cancelled", "lost")
#: Directories never searched: bundle bookkeeping, and an iteration's own
#: files (its step directories are in the job's tree, not there)
SKIP = {"_bundles", "_evaluator", "previous", "__pycache__"}


def _read_json(folder, path):
    """A JSON file of the job, tolerating a header line before the JSON
    (job_data.json)."""
    try:
        text = folder.read_text(path)
    except (OSError, ValueError):
        return None
    start = text.find("{")
    if start < 0:
        return None
    try:
        return json.loads(text[start:])
    except ValueError:
        return None


def _join(*parts):
    return "/".join(p for p in parts if p not in ("", "."))


def _walk(folder, path=""):
    """Like ``os.walk`` over the job's folder: ``(path, dirnames, filenames)``,
    top down; the caller may prune ``dirnames`` in place."""
    try:
        entries = folder.listdir(path)
    except OSError:
        return
    dirnames = [e.name for e in entries if e.is_dir]
    filenames = [e.name for e in entries if e.is_file]
    yield path, dirnames, filenames
    for name in dirnames:
        yield from _walk(folder, _join(path, name))


def _task_rows(manifest):
    rows = []
    for key, record in (manifest.get("tasks") or {}).items():
        history = record.get("history") or []
        reason = record.get("reason")
        if reason is None and history:
            reason = history[-1].get("reason")
        rows.append(
            {
                "key": key,
                "state": record.get("state") or "queued",
                "attempts": record.get("attempts", 0),
                "backend": record.get("backend"),
                "id": record.get("id"),
                "bundle": record.get("bundle"),
                "archive": record.get("archive"),
                "reason": reason,
            }
        )
    return rows


def _frames(folder, checkpoint_path):
    """The running parallel loops in a checkpoint: ``{loop directory: state}``.

    A step's directory is its numbered id joined with "/" (``4``, or
    ``3/iter_1/2`` for a step inside an iteration of a loop), which is how the
    checkpoint names the loop.
    """
    checkpoint = _read_json(folder, checkpoint_path) or {}
    frames = {}
    for frame in checkpoint.get("position") or []:
        loop = frame.get("loop")
        node = frame.get("node")
        if isinstance(loop, dict) and loop.get("parallel") and node:
            frames["/".join(str(n) for n in node)] = loop
    return frames


def _frame_for(folder, loop):
    """The checkpoint frame of the parallel loop in directory ``loop``.

    A loop nested in an iteration of another parallel loop is run by that
    iteration's own evaluator, so its frame is in the iteration's checkpoint
    (``<iteration>/_evaluator/checkpoint.json``), not the job's.
    """
    parts = PurePosixPath(loop).parts
    for n in range(len(parts) - 1, 0, -1):
        evaluator = _join(*parts[:n], "_evaluator", "checkpoint.json")
        if folder.is_file(evaluator):
            return _frames(folder, evaluator).get(loop)
    return _frames(folder, "checkpoint.json").get(loop)


def _iteration_row(folder, directory, name, frame):
    evaluator = _join(directory, name, "_evaluator")
    data = _read_json(folder, _join(evaluator, "job_data.json")) or {}
    checkpoint = _read_json(folder, _join(evaluator, "checkpoint.json")) or {}
    outcome = data.get("iteration") or checkpoint.get("iteration") or {}
    state = data.get("state") or checkpoint.get("state") or "queued"
    if outcome.get("done"):
        state = "finished"
        if outcome.get("break"):
            state = "finished (break)"
        elif outcome.get("skip"):
            state = "finished (skipped)"
    row = {
        "name": name,
        "state": state,
        "started": data.get("start time"),
        "ended": data.get("end time"),
        "job_out": f"{name}/_evaluator/job.out",
        "iteration_out": f"{name}/iteration.out",
        "merged": None,
        "failed": None,
    }
    if frame is not None:
        numbers = {v: int(k) for k, v in (frame.get("directories") or {}).items()}
        k = numbers.get(name)
        if k is not None:
            row["number"] = k
            row["failed"] = k in (frame.get("failed") or [])
            row["merged"] = k < frame.get("next", 1) and not row["failed"]
    return row


#: A folder with more subfolders than this is a long loop's iterations (or
#: something like it). If it is not a parallel loop, its subfolders are not
#: searched: a serial loop of thousands of iterations has hundreds of
#: thousands of folders, and reading them all took minutes.
WIDE = 100
#: How many of a wide folder's subfolders are looked at to tell a parallel loop
#: (whose iterations each have an _evaluator folder) from anything else
PROBE = 5
#: The most folders read in all, so that no job takes long to show
MAX_DIRECTORIES = 5000


def job_tasks(job_directory, max_depth=12, max_directories=MAX_DIRECTORIES):
    """The tasks of every step, and the iterations of every parallel loop.

    Folders with more than ``WIDE`` subfolders that are not a parallel loop's
    iterations are not searched (``not_searched``), and the search stops after
    ``max_directories`` folders (``truncated``).

    Returns
    -------
    dict
        ``{"steps": [{"step", "counts", "tasks"}], "loops": [{"loop",
        "running", "iterations"}], "not_searched": [{"folder", "subfolders"}],
        "truncated": bool, "as_of": seconds since the epoch}``
    """
    base = Path(job_directory)
    result = {
        "steps": [],
        "loops": [],
        "not_searched": [],
        "truncated": False,
        "as_of": time.time(),
    }
    if not base.is_dir():
        return result
    folder = JobFolder(base)
    n_directories = 0
    for here, dirnames, filenames in _walk(folder):
        n_directories += 1
        if n_directories > max_directories:
            result["truncated"] = True
            break
        relative = PurePosixPath(here or ".")
        depth = len(PurePosixPath(here).parts)
        candidates = sorted(d for d in dirnames if d not in SKIP)
        wide = len(candidates) > WIDE
        if wide and not any(
            folder.is_dir(_join(here, d, "_evaluator")) for d in candidates[:PROBE]
        ):
            # Not a parallel loop: neither iterations to list nor searched
            result["not_searched"].append(
                {"folder": relative.as_posix(), "subfolders": len(candidates)}
            )
            iterations = []
            candidates = []
        else:
            # A parallel loop: subdirectories that are iterations with evaluators
            iterations = [
                d for d in candidates if folder.is_dir(_join(here, d, "_evaluator"))
            ]
        if iterations:
            loop = str(relative)
            frame = _frame_for(folder, loop)
            rows = [_iteration_row(folder, here, d, frame) for d in iterations]
            rows.sort(
                key=lambda r: (r.get("number") is None, r.get("number"), r["name"])
            )
            result["loops"].append(
                {"loop": loop, "running": frame is not None, "iterations": rows}
            )
        if relative.name == "tasks" and "manifest.json" in filenames:
            manifest = _read_json(folder, _join(here, "manifest.json")) or {}
            rows = _task_rows(manifest)
            counts = {s: 0 for s in TASK_STATES}
            for row in rows:
                counts[row["state"]] = counts.get(row["state"], 0) + 1
            result["steps"].append(
                {"step": str(relative.parent), "counts": counts, "tasks": rows}
            )
        dirnames[:] = candidates if depth < max_depth else []
        if relative.name == "tasks":
            dirnames[:] = []  # the task directories themselves hold no manifests
    return result
