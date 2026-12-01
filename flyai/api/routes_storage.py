"""存储清理接口：扫描可回收缓存/临时目录，按类别删除。

类别由 `flyai.storage` 统一构造，接口只接受类别 id；普通用户只能清理
自己的上传/备份，管理员额外可清理全局临时目录、迁移备份与字节码缓存。
"""

from __future__ import annotations

from typing import List

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from ..storage import build_categories, delete_categories, scan_categories
from ..user import ADMIN_UID

router = APIRouter(prefix="/api", tags=["storage"])


class DeleteStorageBody(BaseModel):
    ids: List[str] = []


def _categories(request: Request):
    state = request.app.state.flyai
    scope = state.user(request)
    is_admin = scope.uid == ADMIN_UID
    embeddings = getattr(state.config, "embeddings", None)
    cache_file = str(getattr(embeddings, "cache_file", "") or "")
    cats = build_categories(
        state.data_dir, scope.uid, is_admin,
        embedding_cache=cache_file,
    )
    return state, scope, cats


@router.get("/storage/scan")
def scan_storage(request: Request):
    state, _scope, cats = _categories(request)
    categories = scan_categories(cats, state.data_dir)
    total = sum(int(item["size"]) for item in categories)
    return JSONResponse(
        {"categories": categories, "total": total},
        headers={"Cache-Control": "no-store"},
    )


@router.post("/storage/delete")
def delete_storage(body: DeleteStorageBody, request: Request):
    state, _scope, cats = _categories(request)
    ids = [str(item) for item in (body.ids or [])][:50]
    results = delete_categories(cats, ids)
    freed = sum(int(item["freed"]) for item in results if item.get("ok"))
    return JSONResponse(
        {"results": results, "freed": freed},
        headers={"Cache-Control": "no-store"},
    )
