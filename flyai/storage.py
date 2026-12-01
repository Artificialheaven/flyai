"""存储清理：扫描可回收的缓存/临时数据，并按白名单删除。

只处理明确可再生的内容（临时目录、迁移备份、字节码、向量缓存、用户上传的
媒体文件）。会话、角色卡、数据库等用户资产不在清理范围内。

删除逻辑集中在这里而不是接口里，便于测试与复用；所有路径都由调用方按
data_dir/project_root 构造，接口只接受类别 id，不接受任意路径。
"""

from __future__ import annotations

import fnmatch
import os
import shutil
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, Iterable, List, Optional, Sequence, Tuple

from .config import PROJECT_ROOT


@dataclass(frozen=True)
class _Target:
    """一个可清理目标：目录内容、文件本身、通配文件或 Python 字节码目录。"""

    path: Path
    mode: str = "dir"          # dir | file | glob | pycache
    pattern: str = ""


@dataclass(frozen=True)
class Category:
    id: str
    group: str                 # cache | data
    targets: Tuple[_Target, ...]
    admin_only: bool = False
    warning: bool = False


def _safe_path(path: Path) -> Path:
    try:
        return path.resolve()
    except OSError:
        return path.absolute()


def _is_within(path: Path, root: Path) -> bool:
    try:
        _safe_path(path).relative_to(_safe_path(root))
        return True
    except ValueError:
        return False


def _dir_stats(path: Path) -> Tuple[int, int]:
    """递归统计目录里的普通文件大小与数量；不跟随符号链接。"""
    total = 0
    count = 0
    try:
        if path.is_symlink() or not path.is_dir():
            return 0, 0
        for root, dirs, files in os.walk(path, followlinks=False):
            dirs[:] = [
                name for name in dirs
                if not Path(root, name).is_symlink()
            ]
            for name in files:
                child = Path(root, name)
                try:
                    if child.is_symlink():
                        continue
                    total += child.stat().st_size
                    count += 1
                except OSError:
                    continue
    except OSError:
        pass
    return total, count


def _iter_recursive(base: Path, pattern: str) -> Iterable[Path]:
    """按通配符列出文件；只用于 `**/` 模式，跳过符号链接目录。"""
    name_pattern = pattern[3:] if pattern.startswith("**/") else pattern
    try:
        for root, dirs, files in os.walk(base, followlinks=False):
            dirs[:] = [
                name for name in dirs
                if not Path(root, name).is_symlink()
            ]
            for name in files:
                if fnmatch.fnmatch(name, name_pattern):
                    child = Path(root, name)
                    if not child.is_symlink():
                        yield child
    except OSError:
        return


def _iter_flat(base: Path, pattern: str) -> Iterable[Path]:
    try:
        for child in base.glob(pattern):
            if child.is_file() and not child.is_symlink():
                yield child
    except OSError:
        return


def _iter_globs(base: Path, pattern: str) -> Iterable[Path]:
    if pattern.startswith("**/"):
        return _iter_recursive(base, pattern)
    return _iter_flat(base, pattern)


def _iter_pycache(base: Path) -> Iterable[Path]:
    try:
        for root, dirs, _files in os.walk(base, followlinks=False):
            dirs[:] = [
                name for name in dirs
                if not Path(root, name).is_symlink()
            ]
            if "__pycache__" in dirs:
                target = Path(root, "__pycache__")
                if not target.is_symlink():
                    yield target
                dirs.remove("__pycache__")
    except OSError:
        return


def _measure(target: _Target) -> Tuple[int, int]:
    if target.mode == "dir":
        return _dir_stats(target.path)
    if target.mode == "file":
        try:
            if target.path.is_file() and not target.path.is_symlink():
                return target.path.stat().st_size, 1
        except OSError:
            pass
        return 0, 0
    if target.mode == "glob":
        total = 0
        count = 0
        for child in _iter_globs(target.path, target.pattern):
            try:
                total += child.stat().st_size
                count += 1
            except OSError:
                continue
        return total, count
    if target.mode == "pycache":
        total = 0
        count = 0
        for child in _iter_pycache(target.path):
            size, files = _dir_stats(child)
            total += size
            count += files
        return total, count
    return 0, 0


def _delete_target(target: _Target) -> Tuple[int, int]:
    """删除目标，返回 (释放字节数, 删除文件数)。越界/链接目标只删链接本身。"""
    freed = 0
    files = 0
    if target.mode == "dir":
        path = target.path
        if not path.exists() and not path.is_symlink():
            return 0, 0
        if path.is_symlink() or path.is_file():
            return _unlink_path(path)
        for child in list(path.iterdir()):
            size, count = _remove_path(child)
            freed += size
            files += count
        return freed, files
    if target.mode == "file":
        return _unlink_path(target.path)
    if target.mode == "glob":
        for child in list(_iter_globs(target.path, target.pattern)):
            size, count = _unlink_path(child)
            freed += size
            files += count
        return freed, files
    if target.mode == "pycache":
        for child in list(_iter_pycache(target.path)):
            size, count = _remove_path(child)
            freed += size
            files += count
        return freed, files
    return 0, 0


def _unlink_path(path: Path) -> Tuple[int, int]:
    try:
        if path.is_symlink() or not path.exists():
            if path.is_symlink():
                path.unlink()
                return 0, 1
            return 0, 0
        if path.is_dir():
            return _remove_path(path)
        size = path.stat().st_size
        path.unlink()
        return size, 1
    except OSError:
        return 0, 0


def _remove_path(path: Path) -> Tuple[int, int]:
    """删除文件或目录；目录递归删除，符号链接只删链接本身。"""
    if path.is_symlink():
        return _unlink_path(path)
    if path.is_dir():
        size, count = _dir_stats(path)
        try:
            shutil.rmtree(path)
        except OSError:
            return 0, 0
        return size, count
    return _unlink_path(path)


def _display_path(path: Path, base: Path) -> str:
    try:
        return str(_safe_path(path).relative_to(_safe_path(base))).replace("\\", "/")
    except ValueError:
        return str(path).replace("\\", "/")


def build_categories(
    data_dir: Path,
    uid: str,
    is_admin: bool,
    *,
    project_root: Path = PROJECT_ROOT,
    embedding_cache: str = "",
) -> List[Category]:
    """按当前用户构造可清理类别；全局类别仅管理员可见。"""
    data_dir = Path(data_dir)
    uid = str(uid or "").strip()
    cats: List[Category] = []
    if not uid:
        return cats

    # 当前用户的上传/生成媒体与迁移备份
    cats.append(Category(
        id="uploads",
        group="data",
        targets=(_Target(data_dir / "uploads" / uid, "dir"),),
        warning=True,
    ))
    cats.append(Category(
        id="user_backups",
        group="cache",
        targets=(_Target(data_dir / uid, "glob", "**/*.bak-*"),),
    ))

    if not is_admin:
        return cats

    cats.extend([
        Category(
            id="top_backups",
            group="cache",
            targets=(_Target(data_dir, "glob", "*.bak-*"),),
            admin_only=True,
        ),
        Category(
            id="extensions_tmp",
            group="cache",
            targets=(_Target(data_dir / "extensions" / "tmp", "dir"),),
            admin_only=True,
        ),
        Category(
            id="pycache",
            group="cache",
            targets=(_Target(Path(project_root) / "flyai", "pycache"),),
            admin_only=True,
        ),
    ])

    cache_value = str(embedding_cache or "").strip()
    if cache_value:
        cache_path = Path(cache_value).expanduser()
        if not cache_path.is_absolute():
            cache_path = Path(project_root) / cache_path
        # 只清理 data 目录内的缓存文件，避免配置误填时删到系统文件
        if _is_within(cache_path, data_dir):
            cats.append(Category(
                id="embedding_cache",
                group="cache",
                targets=(_Target(cache_path, "file"),),
                admin_only=True,
            ))
    return cats


def scan_categories(
    categories: Sequence[Category], data_dir: Path,
) -> List[Dict[str, object]]:
    """扫描类别大小；没有可清理内容的类别不返回。"""
    data_dir = Path(data_dir)
    out: List[Dict[str, object]] = []
    for cat in categories:
        size = 0
        files = 0
        paths: List[str] = []
        for target in cat.targets:
            target_size, target_files = _measure(target)
            size += target_size
            files += target_files
            shown = _display_path(target.path, data_dir.parent)
            if target.mode == "glob":
                shown = shown.rstrip("/") + "/" + target.pattern
            elif target.mode == "pycache":
                shown = shown.rstrip("/") + "/**/__pycache__"
            paths.append(shown)
        if files <= 0:
            continue
        out.append({
            "id": cat.id,
            "group": cat.group,
            "size": size,
            "files": files,
            "path": paths[0] if len(paths) == 1 else ", ".join(paths),
            "admin_only": cat.admin_only,
            "warning": cat.warning,
        })
    out.sort(key=lambda item: int(item["size"]), reverse=True)
    return out


def delete_categories(
    categories: Sequence[Category], ids: Sequence[str],
) -> List[Dict[str, object]]:
    """按类别 id 删除；未知 id 返回错误而不是抛异常。"""
    by_id = {cat.id: cat for cat in categories}
    results: List[Dict[str, object]] = []
    seen = set()
    for raw_id in ids:
        cid = str(raw_id or "").strip()
        if not cid or cid in seen:
            continue
        seen.add(cid)
        cat = by_id.get(cid)
        if cat is None:
            results.append({
                "id": cid, "ok": False, "freed": 0,
                "files": 0, "error": "unknown",
            })
            continue
        freed = 0
        files = 0
        error = ""
        for target in cat.targets:
            try:
                part_freed, part_files = _delete_target(target)
                freed += part_freed
                files += part_files
            except OSError as exc:
                error = str(exc) or "delete failed"
        results.append({
            "id": cid, "ok": not error, "freed": freed,
            "files": files, "error": error,
        })
    return results
