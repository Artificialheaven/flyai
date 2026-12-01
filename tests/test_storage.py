"""存储清理：按用户隔离的扫描与白名单删除。"""

from pathlib import Path
from types import SimpleNamespace

from fastapi.testclient import TestClient

from flyai.app import create_app
from flyai.config import AppConfig
from flyai.storage import build_categories, delete_categories, scan_categories


def _write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)


def _views(cats, data_dir):
    return {item["id"]: item for item in scan_categories(cats, data_dir)}


def test_user_scan_and_delete_is_scoped(tmp_path):
    data = tmp_path / "data"
    _write(data / "uploads" / "u1" / "a.png", b"x" * 10)
    _write(data / "uploads" / "u1" / "sub" / "b.bin", b"x" * 20)
    _write(data / "uploads" / "u2" / "other.png", b"x" * 5)
    _write(data / "u1" / "characters" / "c.json", b"{}")
    _write(data / "u1" / "characters" / "c.json.bak-1", b"x" * 7)
    _write(data / "u1" / "sessions" / "s.json.bak-2", b"x" * 9)
    _write(data / "users.json.bak-1", b"x" * 3)

    cats = build_categories(data, "u1", False)
    assert {cat.id for cat in cats} == {"uploads", "user_backups"}
    views = _views(cats, data)

    assert views["uploads"]["size"] == 30
    assert views["uploads"]["files"] == 2
    assert views["uploads"]["warning"] is True
    assert views["user_backups"]["size"] == 16
    assert views["user_backups"]["files"] == 2

    results = delete_categories(cats, ["uploads", "user_backups"])
    assert all(item["ok"] for item in results)
    assert sum(item["freed"] for item in results) == 46

    assert not (data / "uploads" / "u1" / "a.png").exists()
    assert not (data / "uploads" / "u1" / "sub" / "b.bin").exists()
    # 其他用户的上传与原始数据不受影响
    assert (data / "uploads" / "u2" / "other.png").exists()
    assert (data / "u1" / "characters" / "c.json").exists()
    assert not (data / "u1" / "characters" / "c.json.bak-1").exists()
    assert (data / "users.json.bak-1").exists()


def test_admin_global_categories(tmp_path):
    data = tmp_path / "data"
    project = tmp_path / "project"
    cache = data / "embeddings_cache.json"
    _write(data / "users.json.bak-1", b"x" * 3)
    _write(data / "extensions" / "tmp" / "install" / "pkg.tar", b"x" * 4)
    _write(project / "flyai" / "agent" / "__pycache__" / "loop.pyc", b"x" * 5)
    _write(cache, b"x" * 6)
    _write(data / "uploads" / "admin" / "img.png", b"x" * 2)

    cats = build_categories(
        data, "admin", True,
        project_root=project, embedding_cache=str(cache),
    )
    assert {
        "uploads", "user_backups", "top_backups",
        "extensions_tmp", "pycache", "embedding_cache",
    } <= {cat.id for cat in cats}
    views = _views(cats, data)
    assert views["top_backups"]["size"] == 3
    assert views["extensions_tmp"]["size"] == 4
    assert views["pycache"]["size"] == 5
    assert views["embedding_cache"]["size"] == 6

    delete_categories(cats, ["top_backups", "extensions_tmp", "pycache", "embedding_cache"])
    assert not (data / "users.json.bak-1").exists()
    assert not (data / "extensions" / "tmp" / "install").exists()
    assert not (data / "embeddings_cache.json").exists()
    assert not (project / "flyai" / "agent" / "__pycache__").exists()
    # 目录本身保留，便于后续扩展重新落盘
    assert (data / "extensions" / "tmp").is_dir()


def test_unknown_and_duplicate_ids(tmp_path):
    data = tmp_path / "data"
    _write(data / "uploads" / "u1" / "a.png", b"x")
    cats = build_categories(data, "u1", False)

    results = delete_categories(cats, ["nope", "uploads", "uploads"])
    assert [item["id"] for item in results] == ["nope", "uploads"]
    assert results[0]["ok"] is False
    assert results[0]["error"] == "unknown"
    assert results[1]["ok"] is True


def test_embedding_cache_outside_data_is_ignored(tmp_path):
    data = tmp_path / "data"
    outside = tmp_path / "outside.json"
    _write(outside, b"keep")
    cats = build_categories(
        data, "admin", True,
        project_root=tmp_path / "project", embedding_cache=str(outside),
    )
    assert "embedding_cache" not in {cat.id for cat in cats}
    assert outside.exists()


def _client(tmp_path: Path, uid: str) -> TestClient:
    data = tmp_path / "data"
    _write(data / "uploads" / uid / "a.png", b"x" * 8)
    app = create_app()
    scope = SimpleNamespace(uid=uid)
    app.state.flyai = SimpleNamespace(
        config=AppConfig(),
        data_dir=data,
        user=lambda _request: scope,
    )
    return TestClient(app)


def test_storage_api_scan_and_delete(tmp_path):
    client = _client(tmp_path, "u1")
    res = client.get("/api/storage/scan")
    assert res.status_code == 200
    assert res.headers["cache-control"] == "no-store"
    data = res.json()
    ids = [item["id"] for item in data["categories"]]
    assert ids == ["uploads"]
    assert data["total"] == 8

    res = client.post("/api/storage/delete", json={"ids": ["uploads", "top_backups"]})
    assert res.status_code == 200
    results = {item["id"]: item for item in res.json()["results"]}
    assert results["uploads"]["ok"] is True
    assert results["uploads"]["freed"] == 8
    # 普通用户不能触碰全局类别
    assert results["top_backups"]["ok"] is False
    assert not (tmp_path / "data" / "uploads" / "u1" / "a.png").exists()
