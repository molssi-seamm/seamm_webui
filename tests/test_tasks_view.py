"""The job's task view: manifests and parallel-loop iterations, from files."""

import json
import shutil
from pathlib import Path

from fastapi.testclient import TestClient

from seamm_webui.main import create_app
from seamm_webui.tasks_view import job_tasks

HEADER = "!MolSSI job_data 1.0\n"


def manifest(path, tasks):
    path.mkdir(parents=True, exist_ok=True)
    (path / "manifest.json").write_text(json.dumps({"version": 1, "tasks": tasks}))


def make_job(job):
    """A job with an ORCA step's tasks and a parallel loop of three iterations,
    the loop still running: iteration 1 merged, 2 failed, 3 running."""
    manifest(
        job / "2" / "tasks",
        {
            "frag-1": {"state": "finished", "attempts": 1, "backend": "local"},
            "frag-2": {
                "state": "failed",
                "attempts": 2,
                "backend": "queue:tc",
                "id": "123#bundle_0000.1#frag-2",
                "bundle": "bundle_0000",
                "history": [{"reason": "exit code 1"}],
            },
            "frag-3": {"state": "running", "attempts": 1},
        },
    )
    manifest(job / "2" / "tasks" / "_bundles" / "bundle_0000.1", {"x": {}})  # ignored
    loop = job / "4"
    for name, data in (
        ("iter_1", {"state": "finished", "iteration": {"done": True}}),
        ("iter_2", {"state": "error"}),
        ("iter_3", {"state": "started"}),
    ):
        evaluator = loop / name / "_evaluator"
        evaluator.mkdir(parents=True)
        (evaluator / "job_data.json").write_text(HEADER + json.dumps(data))
    # A step inside an iteration has tasks of its own
    manifest(loop / "iter_3" / "1" / "tasks", {"a": {"state": "queued"}})
    (job / "checkpoint.json").write_text(
        json.dumps(
            {
                "position": [
                    {
                        "node": ["4"],
                        "loop": {
                            "parallel": True,
                            "next": 3,
                            "failed": [2],
                            "directories": {
                                "1": "iter_1",
                                "2": "iter_2",
                                "3": "iter_3",
                            },
                        },
                    }
                ]
            }
        )
    )


def test_job_tasks(tmp_path):
    job = tmp_path / "Job_000001"
    make_job(job)
    result = job_tasks(job)
    steps = {s["step"]: s for s in result["steps"]}
    assert set(steps) == {"2", "4/iter_3/1"}
    assert steps["2"]["counts"]["finished"] == 1
    assert steps["2"]["counts"]["failed"] == 1
    failed = [t for t in steps["2"]["tasks"] if t["key"] == "frag-2"][0]
    assert failed["reason"] == "exit code 1" and failed["bundle"] == "bundle_0000"
    (loop,) = result["loops"]
    assert loop["loop"] == "4" and loop["running"]
    rows = {r["name"]: r for r in loop["iterations"]}
    assert rows["iter_1"]["state"] == "finished" and rows["iter_1"]["merged"]
    assert rows["iter_2"]["failed"] and not rows["iter_2"]["merged"]
    assert rows["iter_3"]["state"] == "started" and rows["iter_3"]["merged"] is False
    assert rows["iter_3"]["job_out"] == "iter_3/_evaluator/job.out"


def test_after_the_loop(tmp_path):
    """The loop finished: no frame in the checkpoint, iterations still listed."""
    job = tmp_path / "Job_000001"
    make_job(job)
    (job / "checkpoint.json").write_text(json.dumps({"position": []}))
    (loop,) = job_tasks(job)["loops"]
    assert not loop["running"]
    assert all(r["merged"] is None for r in loop["iterations"])


def test_route(tmp_path):
    app = create_app(str(tmp_path / "datastore"))
    client = TestClient(app)
    import seamm_datastore
    from seamm_datastore.database.models import Job
    from seamm_webui.db import get_datastore

    job_dir = tmp_path / "datastore" / "projects" / "default" / "Job_000001"
    job_dir.mkdir(parents=True)
    sample = Path(seamm_datastore.__file__).parent / "data" / "sample_flowchart_v2.flow"
    shutil.copy(sample, job_dir / "flowchart.flow")
    make_job(job_dir)
    job = Job.create(
        1,
        flowchart_filename=str(job_dir / "flowchart.flow"),
        project_names=["default"],
        path=str(job_dir),
        title="test job",
    )
    ds = get_datastore()
    ds.Session.add(job)
    ds.Session.commit()

    body = client.get("/api/jobs/1/tasks").json()
    assert {s["step"] for s in body["steps"]} == {"2", "4/iter_3/1"}
    assert body["loops"][0]["loop"] == "4"
    # A shallow file listing
    shallow = {f["path"] for f in client.get("/api/jobs/1/files?depth=1").json()}
    assert shallow == {"flowchart.flow", "checkpoint.json"}
    assert client.get("/api/jobs/2/tasks").status_code == 404


def test_a_parallel_loop_nested_in_an_iteration(tmp_path):
    """The inner loop's frame is in its iteration's own checkpoint."""
    job = tmp_path / "Job_000001"
    make_job(job)
    inner = job / "4" / "iter_3" / "2"
    for name in ("iter_1", "iter_2"):
        (inner / name / "_evaluator").mkdir(parents=True)
    (job / "4" / "iter_3" / "_evaluator" / "checkpoint.json").write_text(
        json.dumps(
            {
                "position": [
                    {"node": ["4"], "loop": {"only": True}},
                    {
                        "node": ["4", "iter_3", "2"],
                        "loop": {
                            "parallel": True,
                            "next": 2,
                            "failed": [],
                            "directories": {"1": "iter_1", "2": "iter_2"},
                        },
                    },
                ]
            }
        )
    )
    loops = {loop["loop"]: loop for loop in job_tasks(job)["loops"]}
    nested = loops["4/iter_3/2"]
    assert nested["running"]
    rows = {r["name"]: r for r in nested["iterations"]}
    assert rows["iter_1"]["merged"] and rows["iter_2"]["merged"] is False


def test_files_depth(tmp_path):
    from fastapi.testclient import TestClient

    app = create_app(str(tmp_path / "datastore"))
    client = TestClient(app)
    assert client.get("/api/jobs/1/files?depth=0").status_code == 422


def test_a_long_serial_loop_is_not_searched(tmp_path):
    """A folder of many iterations without evaluators is not walked into."""
    job = tmp_path / "Job_000001"
    make_job(job)
    for n in range(150):
        (job / "7" / f"iter_{n:03d}" / "1" / "tasks").mkdir(parents=True)
    # Would be found if the iterations were searched
    manifest(job / "7" / "iter_000" / "1" / "tasks", {"a": {"state": "queued"}})
    result = job_tasks(job)
    assert result["not_searched"] == [{"folder": "7", "subfolders": 150}]
    assert not result["truncated"]
    assert {s["step"] for s in result["steps"]} == {"2", "4/iter_3/1"}
    assert [loop["loop"] for loop in result["loops"]] == ["4"]


def test_a_wide_parallel_loop_is_listed(tmp_path):
    """A parallel loop with many iterations still lists them all."""
    job = tmp_path / "Job_000001"
    job.mkdir()
    for n in range(120):
        (job / "3" / f"iter_{n:03d}" / "_evaluator").mkdir(parents=True)
    result = job_tasks(job)
    (loop,) = result["loops"]
    assert len(loop["iterations"]) == 120
    assert result["not_searched"] == []


def test_the_search_stops_at_its_limit(tmp_path):
    job = tmp_path / "Job_000001"
    make_job(job)
    result = job_tasks(job, max_directories=3)
    assert result["truncated"]


def test_archived_iterations(tmp_path):
    """After the loop, its successful iterations archived in seamm_iterations.zip
    are still listed, with the tasks of the steps inside them."""
    import os
    import zipfile

    job = tmp_path / "Job_000001"
    make_job(job)
    (job / "checkpoint.json").write_text(json.dumps({"position": []}))
    loop = job / "4"
    with zipfile.ZipFile(loop / "seamm_iterations.zip", "w") as z:
        for name in ("iter_1", "iter_3"):
            for dirpath, _, filenames in os.walk(loop / name):
                for filename in filenames:
                    path = Path(dirpath) / filename
                    z.write(path, path.relative_to(loop).as_posix())
            shutil.rmtree(loop / name)
    assert sorted(p.name for p in loop.iterdir()) == ["iter_2", "seamm_iterations.zip"]

    result = job_tasks(job)
    assert {s["step"] for s in result["steps"]} == {"2", "4/iter_3/1"}
    (found,) = result["loops"]
    rows = {r["name"]: r for r in found["iterations"]}
    assert sorted(rows) == ["iter_1", "iter_2", "iter_3"]
    assert rows["iter_1"]["state"] == "finished"
    assert rows["iter_3"]["state"] == "started"
