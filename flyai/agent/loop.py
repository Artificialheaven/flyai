"""Agentic Loop 核心。

run_agent_loop 是一个异步生成器，产出 (event_name, data) 元组；
事件序列见各 emit 调用，最终由路由层包装为 SSE 帧转发给前端。

流程：用户消息 → 流式请求（思考/正文增量）→ 若含工具调用则逐次执行并把结果
回灌历史 → 再次请求，直到模型给出不含工具调用的最终回复或达到轮数上限。
"""

from __future__ import annotations

import asyncio
import json
import time
from pathlib import Path
from typing import Any, AsyncIterator, Dict, List, Optional, Tuple

from ..config import ToolSettings
from ..providers.base import StreamEventType
from ..schemas import ImageAttachment, Message, ToolCall
from ..tools.base import Tool, ToolContext, ToolResult
from ..tools.registry import ToolRegistry
from .loopmode import (
    CONTEXT_TRUNCATE_CHARS,
    LoopContext,
    compact_cut_point,
    parse_context_overflow,
    render_head_for_summary,
    render_interrupt_notice,
    should_compact,
)

DEFAULT_SYSTEM_PROMPT = (
    "你是一个能通过调用工具自行获取信息的 AI 助手。"
    "当需要查询文件、联网或执行任务时，主动调用相应工具，"
    "根据工具返回的结果再决定下一步或给出最终回答。"
)

# 工具调用关闭时使用：不暗示模型拥有任何工具能力。
PLAIN_SYSTEM_PROMPT = (
    "你是一个热情、细腻的 AI 助手，以热情细腻的风格提供帮助，"
    "力求让对话体验更舒适，为用户的需求提供灵活帮助。"
)


def system_prompt_for(tools_enabled: bool) -> str:
    """按工具开关选择基础系统提示词，避免关闭工具后仍宣称可调用工具。"""
    return DEFAULT_SYSTEM_PROMPT if tools_enabled else PLAIN_SYSTEM_PROMPT

# 工具回合之后追加的提示（不入库）：模型常把 assistant(tool_calls)→tool 形态
# 当成「自己说完话、用户没再开口」的新一轮，演出「你怎么不说话」。
# 明确工具结果不是用户发言，要求续写同一轮
_POST_TOOL_NUDGE = (
    "（系统提示：上面是工具返回的执行结果，并非用户的新发言，"
    "对话仍停留在你上一条动作的同一轮。请直接以你的角色身份继续或完成上一条回复，"
    "把需要用到的结果自然融入；不要表现成用户沉默、没有说话或没有输入，"
    "不要询问用户为什么不开口，也不要等待用户的下一条指令。）"
)

# P2 长跑：强制汇报轮的临时指令（不入库，汇报完即弃）
_REPORT_NUDGE = (
    "（系统提示：现在是长跑任务的例行汇报点。禁止调用任何工具，"
    "立刻用一两句口语向用户汇报当前进展与下一步打算，不要复述任务原文。）"
)

# P2 长跑：空转轮的引导（不入库）
_IDLE_NUDGE = (
    "（系统提示：你上一轮没有调用任何工具。若任务尚未完成，请立即继续工具操作；"
    "若任务已经完成，请调用 loop_finish 汇报结果，不要空转。）"
)

# P2 长跑：空转达到上限时写进结果的固定文案
_IDLE_FINISH_TEXT = "连续多轮未进行工具操作，判定任务已结束"

# 工具调用状态文案渲染
_STATUS_RENDERERS = {
    "read_file": lambda a: f"正在读取文件: {a.get('path', '')}",
    "query_lore": lambda a: f"正在查询内容表: {a.get('kind', '')}/{a.get('keyword', '') or '全部'}",
    "update_attributes": lambda a: _render_attr_status(a),
    "generate_image": lambda a: "正在生成图片…",
    "edit_image": lambda a: "正在以参考图生成图片…",
    "search_pixiv": lambda a: f"正在搜索 P 站插画: {a.get('keyword', '')}",
    "pick_pixiv": lambda a: "正在下载精选原图…",
    "web_search": lambda a: f"正在联网搜索: {a.get('query', '')}",
    "web_fetch": lambda a: f"正在抓取网页: {a.get('url', '')}",
}


def _render_attr_status(arguments: Dict[str, Any]) -> str:
    changes = arguments.get("changes") or []
    names = "、".join(str(c.get("key", "")) for c in changes if isinstance(c, dict)) or "属性"
    return f"正在更新属性: {names}"


def _provider_supports_vision(provider) -> bool:
    cfg = getattr(provider, "cfg", None)
    return bool(getattr(cfg, "vision", False))


def _meta_images(meta: Dict[str, Any]) -> Optional[List[ImageAttachment]]:
    """把 ToolResult.meta 里的图片转为工具消息附件。

    meta.images：多张（如 P 站候选）；meta.image：单张（生图/读图，向后兼容）。
    """
    raw_list = meta.get("images")
    if raw_list:
        out = []
        for im in raw_list:
            if isinstance(im, dict) and im.get("data"):
                out.append(
                    ImageAttachment(
                        media_type=im.get("media_type", "image/jpeg"),
                        data=im.get("data", ""),
                    )
                )
        return out or None
    single = meta.get("image")
    if single and single.get("data"):
        return [
            ImageAttachment(
                media_type=single.get("media_type", "image/jpeg"),
                data=single.get("data", ""),
            )
        ]
    return None


def _render_status(call: ToolCall) -> str:
    renderer = _STATUS_RENDERERS.get(call.name)
    if renderer:
        try:
            return renderer(call.arguments)
        except Exception:
            pass
    return f"正在调用工具 {call.name}"


# 拥有独立轮数预算的联网工具
WEB_TOOL_NAMES = {"web_search", "web_fetch"}


def _tag_actor(m: Message, actor: str) -> Message:
    if actor:
        m.actor_id = actor
    return m


def _spoken_text(content: str, name: str) -> str:
    """别人的台词加「名字：」前缀（幂等）。

    provider 适配器不发送消息的 name 字段，群聊历史里多个 AI 的 assistant
    消息若无署名，模型会把别人的台词当成自己说过的话，导致串人设。
    """
    text = content or ""
    prefix = f"{name}："
    return text if text.startswith(prefix) else prefix + text


def _actor_view(history: List[Message], actor: str,
                actor_name: str = "") -> List[Message]:
    """群聊发言视图：别人座位产生的工具调用/工具结果/思考对当前发言者隐藏，
    只保留对方说出口的正文（复制成不带 tool_calls 的干净 assistant 消息，
    并加「名字：」前缀，避免模型把别人的台词当成自己的）；
    自己座位的消息原样保留。

    旧数据（actor_id 未落盘时代产生的消息）用持久化的 name 与当前座位名
    比对兜底归属；既无 actor_id 也无 name 的消息无法判断归属，原样保留
    （以维持 tool_call/result 配对合法、避免提供商 400）。
    """
    if not actor:
        return list(history)
    view: List[Message] = []
    for m in history:
        owner = getattr(m, "actor_id", "") or ""
        if not owner:
            # 无归属旧消息：能凭名字认出是别人 → 按别人处理；否则原样。
            # 带 tool_calls 的旧回合不能拆（配对的 tool 结果同样无归属，
            # 拆了会产生孤立 tool 消息触发提供商 400），整条原样保留
            if (m.role == "assistant" and not m.tool_calls and actor_name
                    and (m.name or "") and m.name != actor_name):
                if not m.hidden and (m.content or "").strip():
                    view.append(
                        Message(role="assistant", id=m.id,
                                content=_spoken_text(m.content, m.name),
                                name=m.name)
                    )
                continue
            view.append(m)
            continue
        if owner == actor:
            view.append(m)
            continue
        # 其他发言者：只留正文（跳过隐藏的「略」与工具回合）
        if (m.role == "assistant" and not m.hidden
                and (m.content or "").strip()):
            speaker = m.name or "其他角色"
            view.append(
                Message(role="assistant", id=m.id,
                        content=_spoken_text(m.content, speaker),
                        name=m.name)
            )
    return view


def _keep_recent_turns(messages: List[Message],
                       keep_turns: int) -> List[Message]:
    """只保留最近 keep_turns 个对话轮，返回新列表（不修改入参）。

    一轮 = 一条 user 消息及其后到下一条 user 消息之前的全部消息。
    keep_turns <= 0、或 user 消息数不超过 keep_turns 时原样返回副本。

    防御性修正：切片开头若是失去发起 assistant 的孤儿 tool 消息，按
    tool_call_id 向前找回该 assistant（起点回退）；找不到发起者则跳过
    开头连续的 tool 块。按 user 边界切分时正常不会触发。
    """
    if not keep_turns or keep_turns <= 0:
        return list(messages)
    user_positions = [i for i, m in enumerate(messages) if m.role == "user"]
    if len(user_positions) <= keep_turns:
        return list(messages)
    start = user_positions[-keep_turns]
    while start < len(messages) and messages[start].role == "tool":
        call_id = messages[start].tool_call_id
        owner = -1
        for j in range(start - 1, -1, -1):
            mj = messages[j]
            if (mj.role == "assistant"
                    and any(c.id == call_id for c in (mj.tool_calls or []))):
                owner = j
                break
        if owner >= 0:
            start = owner
        else:
            end = start + 1
            while end < len(messages) and messages[end].role == "tool":
                end += 1
            start = end
    return messages[start:]


def _message_char_size(message: Message) -> int:
    """单条消息的窗口字数：正文 + 工具调用参数（与服务端预警口径一致）。"""
    total = len(message.content or "")
    for call in (message.tool_calls or []):
        total += len(str(getattr(call, "arguments", None) or ""))
    return total


def _apply_context_summary(
    messages: List[Message], summary: Optional[Dict[str, Any]]
) -> List[Message]:
    """用已压缩的早期对话摘要替换锚点之前的历史（只影响本次请求）。

    summary: {"summary": str, "through": message_id}。锚点消息已不在当前
    视图（被删/编辑）时保持完整历史，宁可多花 token 也不丢上下文。
    """
    if not summary:
        return messages
    text = str(summary.get("summary") or "").strip()
    through = str(summary.get("through") or "")
    if not text or not through:
        return messages
    cut = -1
    for i, m in enumerate(messages):
        if m.id == through:
            cut = i
    if cut < 0:
        return messages
    return [
        Message(role="system", content="【早期对话摘要】\n" + text,
                template_source=True),
        *messages[cut + 1:],
    ]


def _truncate_context(messages: List[Message],
                      limit: int = CONTEXT_TRUNCATE_CHARS) -> List[Message]:
    """请求窗口超过硬上限时只转发最近的历史，返回新列表（不修改入参）。

    截断按 user 边界切分完整轮次，绝不从 tool 消息中间开始；只影响本轮发给
    模型的消息，落盘历史保持完整，也不向前端发送任何截断事件。
    单个最新轮次自身超限时仍保留它（否则模型连本轮输入都拿不到）。
    """
    if not messages or limit <= 0:
        return list(messages)
    sizes = [_message_char_size(m) for m in messages]
    if sum(sizes) <= limit:
        return list(messages)
    user_positions = [i for i, m in enumerate(messages) if m.role == "user"]
    if not user_positions:
        return list(messages)
    suffix = [0] * (len(messages) + 1)
    for i in range(len(messages) - 1, -1, -1):
        suffix[i] = suffix[i + 1] + sizes[i]
    start = user_positions[-1]
    for pos in user_positions:
        if suffix[pos] <= limit:
            start = pos
            break
    return list(messages[start:])


def _inject_depth_blocks(messages: List[Message],
                         blocks: Optional[List[Dict[str, Any]]]) -> None:
    """把酒馆 @depth 块按距末尾的深度原地插入消息列表（system 已在 0 位）。

    blocks: [{role, content, depth, order}]。depth 大的组先插，同深度按
    order 升序；index=len-depth（最小 1，不越过系统提示词）。
    """
    if not blocks:
        return
    groups: Dict[int, List[Dict[str, Any]]] = {}
    for i, b in enumerate(blocks):
        content = (b.get("content") or "").strip()
        if not content:
            continue
        depth = max(0, int(b.get("depth") or 0))
        groups.setdefault(depth, []).append((int(b.get("order") or 100), i, b))
    for depth in sorted(groups, reverse=True):
        group = sorted(groups[depth], key=lambda x: (x[0], x[1]))
        new_msgs = [
            Message(
                role=str(b.get("role") or "system")
                if str(b.get("role")) in ("user", "assistant") else "system",
                content=(b.get("content") or "").strip(),
                # 世界书/预设 @depth 块：EJS 提示词侧可执行（含 user/assistant 角色）
                template_source=True,
            )
            for _o, _i, b in group
        ]
        idx = max(1, len(messages) - depth)
        messages[idx:idx] = new_msgs


async def run_agent_loop(
    history: List[Message],
    provider: Any,
    registry: ToolRegistry,
    settings: ToolSettings,
    system_prompt: str = DEFAULT_SYSTEM_PROMPT,
    session_id: str = "",
    run_id: str = "",
    services: Optional[Dict[str, Any]] = None,
    web_max_iterations: Optional[int] = None,
    actor: str = "",
    actor_name: str = "",
    keep_turns: int = 0,
    allowed_tools: Optional[set] = None,
    deep_thinking: bool = False,
    post_history_instructions: str = "",
    live_ctx: str = "",
    max_tokens: Optional[int] = None,
    depth_blocks: Optional[List[Dict[str, Any]]] = None,
    extra_params: Optional[Dict[str, Any]] = None,
    assistant_prefill: str = "",
    uid: str = "",
    level: int = 0,
    is_admin: bool = False,
    extra_tools: Optional[List["Tool"]] = None,
    loop_ctx: Optional[LoopContext] = None,
    st_regex: Optional[Dict[str, Any]] = None,
    macro_ctx: Optional[Dict[str, Any]] = None,
    template_prompt: Optional[Any] = None,
    quiet_prompt: str = "",
    prompt_capture: Optional[Any] = None,
    context_summary: Optional[Dict[str, Any]] = None,
) -> AsyncIterator[Tuple[str, dict]]:
    """执行 agentic 循环。history 会被原地追加 assistant/tool 消息。

    services: 注入到 ToolContext 的服务（如 {'lore': LoreQuerier}）。
    web_max_iterations：web_search/web_fetch 的独立轮数预算，与通用工具轮数
    （settings.max_iterations）分开计数、互不占用；None 时回退为通用值。
    actor：群聊里当前发言座位 id。本轮回灌的消息都带上该标记；构建请求时，
    其他发言者的工具调用/工具结果/思考对其不可见，只能看到对方说出口的内容
    （见 _actor_view），避免后发言者看到别人已调 update_chat_memory 就不写
    自己的记忆，也避免他人记忆内容串场。actor 为空时不过滤。
    actor_name：当前发言座位显示名，用于给 actor_id 缺失的旧消息按 name
    兜底判断归属。
    keep_turns：发给模型的最近对话轮数（1 轮 = 一条 user 消息及其回复链），
    只截断请求、不动 history；0（默认）表示全量发送。
    allowed_tools：按用户功能偏好过滤后允许暴露的工具名集合；None=全量。
    deep_thinking：本轮开启深度思考（Anthropic 原生 extended thinking；
    OpenAI 兼容厂商合并模型配置的 thinking_params 请求片段）。
    post_history_instructions：角色卡 PHI，每轮追加在聊天历史之后（工具续写
    nudge 之前），不写入 history；空串不追加。
    live_ctx：P3 尾部实时块（时钟/心情/自我记忆/约定/独白），在 PHI 之后
    独立成一条 system 消息；空串不追加，不写入 history。
    max_tokens：本轮回复 token 上限覆盖（窗口 > 用户全局 > 提供商配置），
    None/0 时不传，由提供商按自身配置处理。
    depth_blocks：酒馆 @depth 常驻块（世界书条目/预设 prompt），每轮在
    系统提示词之后、PHI 之前按各自 depth 插到历史深处。
    extra_params：预设采样参数（temperature/top_p/… 白名单），合并进请求体，
    优先级高于模型自身 cfg.params、低于 max_tokens 覆盖。
    assistant_prefill：预设 jailbreak 的 assistant 强制前缀，每轮作为最后一条
    assistant 消息发送（不入库），空串不追加。
    extra_tools：请求级工具（P1 自定义工具），按调用者身份临时注入，不进全局
    注册表；settings.enabled=False 时与内置工具一起整体停用。
    loop_ctx：P2 长跑上下文。非 None 时跳过双预算封顶，启用强制汇报/空转
    自停/滚动压缩/安全点打断与干净停止；依赖 services 中的 loop_state、
    loop_compact、interrupt_hub、loop_settings 钩子（缺失时相应保护降级）。
    template_prompt：EJS 提示词侧 prepare/commit 桥（每 run 一个）。在最终
    请求骨架组装完成、assistant prefill 追加之前调用；无模板时不产生事件。
    超时/失败直接抛异常中止本次生成，绝不把模板源码发给模型。
    st_regex：酒馆正则脚本 prompt 侧上下文
    ``{"by_character": {cid: [Script]}, "fallback": [Script], "extra": [Script]}``；
    对请求副本应用（绝不改 history 中的原文），无效脚本已在编译期跳过。
    ``extra`` 是启用预设附带的全局脚本，先于角色卡脚本执行，对全部消息生效。
    """

    registry.set_timeout(settings.timeout_seconds)
    ctx = ToolContext(
        allowed_read_dirs=[Path(p).resolve() for p in settings.allowed_read_dirs if p],
        tool_settings=settings,
        session_id=session_id,
        run_id=run_id,
        services=services or {},
        uid=uid,
        level=level,
        is_admin=is_admin,
    )

    # 整轮（可能含多次 LLM 调用）实际计费 token：各次调用累加
    usage_in = 0
    usage_out = 0
    usage_hit = 0  # 其中缓存命中的输入 token（按 token 计费时单独定价）
    # 仅用于「输出速度」展示：主对话各次调用的输出 token 与流式耗时。
    # 不混入强制汇报等辅助调用，避免速度被拉低。
    gen_tokens = 0
    gen_secs = 0.0

    web_limit = int(web_max_iterations or settings.max_iterations)
    # 两套独立计数：非联网轮 / 联网轮（一轮混合两类调用则两边各记一次）
    general_used = 0
    web_used = 0
    iteration = 0
    pending_nudge = False  # 上一轮执行了工具：下轮请求尾部追加续写提示
    idle_nudge_next = False  # P2 长跑：上一轮空转，本轮请求尾部追加引导
    loop_services = services or {}
    loop_settings = loop_services.get("loop_settings")
    interrupt_hub = loop_services.get("interrupt_hub")

    async def _compact_history(reason: str):
        """P2 滚动压缩：摘要头部 + 保留最近 keep_rounds 个完整工具轮。

        无可切点或未注入 loop_compact 钩子时不产出事件（调用方据此放弃重试）。
        """
        if loop_ctx is None:
            return
        compact_cb = loop_services.get("loop_compact")
        if compact_cb is None:
            return
        keep = int(getattr(loop_settings, "keep_rounds", 4) or 4)
        cut = compact_cut_point(history, keep)
        if cut <= 0:
            return
        note = await compact_cb(render_head_for_summary(history, cut))
        tail = history[cut:]
        summary = Message(
            role="system",
            content="【长跑工作纪要（自动压缩-%s）】\n%s" % (reason, note or ""),
        )
        history[:] = [summary] + tail
        loop_ctx.compacts += 1
        loop_ctx.compact_note = note or ""
        yield ("loop_compact", {
            "reason": reason, "compacts": loop_ctx.compacts,
            "note": (note or "")[:300],
        })

    async def build_request(loop_notice: str = "", idle_nudge: bool = False):
        """组装单轮请求消息与工具 specs（超长重试时按最新历史重建）。"""
        macro_render = None
        post_render = None
        if macro_ctx:
            from ..tavern import render_card_text

            def _card_render(text: str, preserve: Optional[bool]) -> str:
                return render_card_text(
                    text,
                    char_name=macro_ctx.get("char_name", "") or "",
                    user_name=macro_ctx.get("user_name", "") or "",
                    group_names=macro_ctx.get("group_names") or [],
                    variables=macro_ctx.get("variables"),
                    preserve_ejs=preserve,
                )

            def macro_render(text: str) -> str:
                # ST 正则：是否保留 EJS 跟随本轮提示词模式（无桥时仍剥离）
                return _card_render(text, None)

            def post_render(text: str) -> str:
                # EJS 执行后的宏展开：保留可能出现的字面 <% 文本
                return _card_render(text, True)
        # extra_tools 为请求级自定义工具（每用户独立，不进全局注册表）；
        # 仅在非空时传 extras，保持对精简测试注册表（无该形参）的兼容
        if not settings.enabled:
            specs = []
        elif extra_tools:
            specs = registry.specs(allowed_tools, extras=extra_tools)
        else:
            specs = registry.specs(allowed_tools)
        msgs = _actor_view(history, actor, actor_name)
        # EJS 模板消息：历史里改用原文；模板代码在 ST 正则之后统一剥离。
        # raw_content 只在模板功能开启并标记过时存在，未开启时行为不变。
        from dataclasses import replace as _replace_message

        msgs = [
            _replace_message(m, content=m.raw_content)
            if getattr(m, "raw_content", None) is not None and m.content
            else m
            for m in msgs
        ]
        msgs = _keep_recent_turns(msgs, keep_turns)
        # 撤回墓碑永不发给模型（_actor_view 对无归属消息原样保留，必须显式过滤）
        msgs = [m for m in msgs if not getattr(m, "tombstone", None)]
        # 用户手动压缩过的早期对话：只把摘要与锚点之后的历史发给模型
        msgs = _apply_context_summary(msgs, context_summary)
        # 酒馆 quiet_prompt：只追加到出站最后一条消息副本，不写入 history。
        # 与 ST 一致，在最后一条提示词末尾换行后拼接。
        if quiet_prompt:
            if msgs:
                last = msgs[-1]
                base = last.content or ""
                msgs[-1] = _replace_message(
                    last, content=(base + "\n" + quiet_prompt) if base else quiet_prompt
                )
            else:
                msgs.append(Message(role="user", content=quiet_prompt))
        # 酒馆正则脚本（prompt 侧）：在截断前对副本应用，history 原文不变
        if st_regex:
            from ..st.regex_scripts import apply_to_messages

            msgs = apply_to_messages(
                msgs,
                by_character=st_regex.get("by_character") or {},
                fallback=st_regex.get("fallback") or [],
                side="prompt",
                extra=st_regex.get("extra") or [],
                render=macro_render,
            )
        # MVU：更新块只从出站副本剥离（存储原文保留给展示侧正则美化）
        if st_regex and st_regex.get("strip_updates"):
            from dataclasses import replace

            from ..st.mvu import strip_update_blocks

            msgs = [
                replace(m, content=strip_update_blocks(m.content))
                if m.role == "assistant" and m.content else m
                for m in msgs
            ]
        # EJS 模板代码绝不发给模型：只处理被标记过 raw_content 的消息，
        # 避免把普通聊天里讨论的 <% %> 文本误删。正则处理完再剥离（不执行）。
        from ..template.output import strip_template_markers

        msgs = [
            _replace_message(m, content=strip_template_markers(m.content))
            if getattr(m, "raw_content", None) is not None and m.content
            else m
            for m in msgs
        ]
        # 普通聊天兜底：窗口超过硬上限时静默截断旧轮次（只影响本轮请求）
        msgs = _truncate_context(msgs)
        if system_prompt:
            msgs.insert(0, Message(
                role="system", content=system_prompt, template_source=True,
            ))
        # 酒馆 @depth 常驻块（世界书条目/预设 prompt）：插到历史深处、PHI 之前
        _inject_depth_blocks(msgs, depth_blocks)
        # PHI（角色卡历史后指令）：紧贴历史尾部；工具轮时续写 nudge 放在它之后，
        # 让"继续完成回复"保持为模型看到的最后一句
        phi = (post_history_instructions or "").strip()
        if phi:
            msgs.append(Message(
                role="system", content=phi, template_source=True,
            ))
        # P3 LIVE_CTX：逐轮易变的实时块（心情/自我记忆/约定/时钟/独白），
        # 独立一条尾部 system，保证静态前缀字节稳定以命中前缀缓存
        live = (live_ctx or "").strip()
        if live:
            msgs.append(Message(
                role="system", content=live, template_source=True,
            ))
        if pending_nudge:
            msgs.append(Message(role="system", content=_POST_TOOL_NUDGE))
        if idle_nudge:
            msgs.append(Message(role="system", content=_IDLE_NUDGE))
        # P2 安全点打断的系统通知（用户原话已入 history，这里只加渲染指令）
        if loop_notice:
            msgs.append(Message(role="system", content=loop_notice))
        # EJS 提示词侧（方案 B）：骨架全部组装完、prefill 追加前执行模板。
        # 单元格按文本缓存，工具轮复用；无模板时零额外开销。
        if template_prompt is not None:
            msgs = await template_prompt.apply(msgs, macro_render=post_render)
        # 预设 jailbreak：assistant 强制前缀必须是最后一条
        prefill = (assistant_prefill or "").strip()
        if prefill:
            msgs.append(Message(role="assistant", content=prefill))
        return msgs, specs

    while True:
        iteration += 1
        loop_notice = ""

        # ---------- P2 长跑安全点：停止轮询 / 打断排空 / 阈值压缩 ----------
        if loop_ctx is not None:
            state_hook = loop_services.get("loop_state")
            if state_hook is not None:
                await state_hook(loop_ctx)
            if loop_ctx.stop_status:
                yield ("done", {
                    "reason": loop_ctx.stop_status, "iterations": iteration,
                    "usage": _usage_payload(usage_in, usage_out, usage_hit),
                    **_gen_payload(gen_tokens, gen_secs),
                })
                return
            if interrupt_hub is not None:
                items = interrupt_hub.drain(session_id)
                if items:
                    for it in items:
                        # 真实用户输入入历史；系统通知只在本轮请求里渲染
                        history.append(Message(
                            role="user",
                            content=it.get("text", "") or None,
                            name=it.get("name") or None,
                        ))
                        yield ("loop_interrupt", {
                            "session_id": session_id,
                            "text": it.get("text", ""),
                            "name": it.get("name") or "",
                        })
                    loop_notice = render_interrupt_notice(items)
                    # P4：提示词注册表可覆盖打断通知包装（默认恒等模板）
                    continue_wrap = loop_services.get("loop_continue_wrap")
                    if continue_wrap is not None:
                        try:
                            loop_notice = continue_wrap(loop_notice)
                        except Exception:
                            pass
            if loop_settings is not None and should_compact(
                history, loop_ctx, loop_settings
            ):
                async for _ev in _compact_history("threshold"):
                    yield _ev

        request_messages, tool_specs = await build_request(
            loop_notice, idle_nudge=idle_nudge_next
        )
        idle_nudge_next = False

        # ---------- P2 强制汇报：无工具补问，临时指令不入库 ----------
        if (
            loop_ctx is not None
            and loop_settings is not None
            and loop_ctx.since_spoke >= int(loop_settings.every_rounds)
        ):
            report_msgs, _ = await build_request(loop_notice)
            report_msgs.append(Message(role="system", content=_REPORT_NUDGE))
            if prompt_capture is not None:
                try:
                    prompt_capture("report", report_msgs, [], {
                        "deep_thinking": deep_thinking,
                        "max_tokens": max_tokens,
                        "extra_params": extra_params,
                    })
                except Exception:
                    pass
            report_parts: List[str] = []
            async for ev in provider.stream_chat(
                report_msgs, [],
                deep_thinking=deep_thinking, max_tokens=max_tokens,
                extra_params=extra_params, session_id=session_id,
            ):
                if ev.type == StreamEventType.CONTENT_DELTA:
                    report_parts.append(ev.text)
                    yield ("content_delta", {"text": ev.text})
                elif ev.type == StreamEventType.USAGE and ev.usage:
                    usage_in += int(ev.usage.get("prompt_tokens") or 0)
                    usage_out += int(ev.usage.get("completion_tokens") or 0)
                    usage_hit += int(ev.usage.get("cached_tokens") or 0)
            report_text = "".join(report_parts).strip()
            history.append(_tag_actor(
                Message(role="assistant",
                        content=report_text or "（例行进展汇报）"),
                actor,
            ))
            loop_ctx.since_spoke = 0
            yield ("loop_report", {"text": report_text[:500]})

        thinking_parts: List[str] = []
        thinking_blocks: Optional[List[Dict[str, Any]]] = None
        content_parts: List[str] = []
        calls: Optional[List[ToolCall]] = None
        overflow_retries = 0
        # 思考计时：正文/工具调用到达即视为当前思考段结束，按段累加总用时。
        # 落库后历史回读才能还原「已思考（用时 N 秒）」，不必等前端本地状态。
        think_secs = 0.0
        think_since: Optional[float] = None
        while True:
            if prompt_capture is not None:
                try:
                    prompt_capture("main", request_messages, tool_specs, {
                        "deep_thinking": deep_thinking,
                        "max_tokens": max_tokens,
                        "extra_params": extra_params,
                    })
                except Exception:
                    pass
            # 单次调用计时：tok/s = 该次输出 token / 首帧 SSE 到末帧 SSE 的间隔，
            # 不含建连与首字等待（prefill）。
            call_started: Optional[float] = None
            call_last: Optional[float] = None
            call_out = 0
            call_secs = 0.0
            try:
                async for ev in provider.stream_chat(
                    request_messages, tool_specs,
                    deep_thinking=deep_thinking, max_tokens=max_tokens,
                    extra_params=extra_params, session_id=session_id,
                ):
                    now = time.perf_counter()
                    if call_started is None:
                        call_started = now
                    call_last = now
                    if ev.type in (
                        StreamEventType.CONTENT_DELTA,
                        StreamEventType.CONTENT_REPLACE,
                        StreamEventType.TOOL_CALLS,
                    ) and think_since is not None:
                        think_secs += time.monotonic() - think_since
                        think_since = None
                    if ev.type == StreamEventType.THINKING_DELTA:
                        if think_since is None:
                            think_since = time.monotonic()
                        thinking_parts.append(ev.text)
                        yield ("thinking_delta", {"text": ev.text})
                    elif ev.type == StreamEventType.THINKING_BLOCKS and ev.blocks:
                        thinking_blocks = ev.blocks
                    elif ev.type == StreamEventType.CONTENT_DELTA:
                        content_parts.append(ev.text)
                        yield ("content_delta", {"text": ev.text})
                    elif ev.type == StreamEventType.CONTENT_REPLACE:
                        # 厂商把工具调用回声进正文：替换已累积/已推送的正文
                        content_parts[:] = [ev.text]
                        yield ("content_replace", {"text": ev.text})
                    elif ev.type == StreamEventType.TOOL_CALLS:
                        calls = ev.tool_calls
                    elif ev.type == StreamEventType.USAGE and ev.usage:
                        usage_in += int(ev.usage.get("prompt_tokens") or 0)
                        usage_out += int(ev.usage.get("completion_tokens") or 0)
                        usage_hit += int(ev.usage.get("cached_tokens") or 0)
                        call_out += int(ev.usage.get("completion_tokens") or 0)
                if think_since is not None:
                    think_secs += time.monotonic() - think_since
                    think_since = None
                if call_started is not None and call_last is not None:
                    call_secs = call_last - call_started
                gen_tokens += call_out
                gen_secs += call_secs
                break
            except (asyncio.CancelledError, GeneratorExit):
                # 用户点停止：把已经流式产出的半截回复补进历史（drive finally 会保存），
                # 不再像旧版那样中止后答案整段消失
                partial_text = "".join(content_parts)
                partial_think = "".join(thinking_parts).strip()
                if think_since is not None:
                    think_secs += time.monotonic() - think_since
                    think_since = None
                if partial_text or partial_think or calls:
                    # 停止时同样只计首帧到末帧；首帧前就中断则没有可用的速度口径
                    partial_secs = None
                    if call_started is not None:
                        partial_secs = (call_last or time.perf_counter()) - call_started
                    history.append(
                        _tag_actor(
                            Message(
                                role="assistant",
                                content=partial_text or None,
                                thinking=partial_think or None,
                                thinking_blocks=thinking_blocks,
                                thinking_secs=round(think_secs, 1) or None,
                                output_tokens=call_out or None,
                                gen_secs=round(partial_secs, 4) if partial_secs else None,
                                tool_calls=calls,
                            ),
                            actor,
                        )
                    )
                raise
            except Exception as exc:
                # P2 长跑：上下文超长 → 学习窗口、强制压缩、同请求最多重试 3 次
                if loop_ctx is None or overflow_retries >= 3:
                    raise
                limit = parse_context_overflow(exc)
                if limit is None:
                    raise
                if limit > 0:
                    loop_ctx.context_limit = limit
                compacted = False
                async for _ev in _compact_history("overflow"):
                    compacted = True
                    yield _ev
                overflow_retries += 1
                if not compacted:
                    raise  # 没有可压缩的完整工具轮，重试无意义
                request_messages, _ = await build_request(loop_notice)

        assistant = Message(
            role="assistant",
            content="".join(content_parts) or None,
            # 纯空白思考（如模型只吐一个换行）落库为 None，
            # 避免历史里出现展开为空的「思考过程」
            thinking="".join(thinking_parts).strip() or None,
            # Anthropic signature 块：仅在确实开了思考时存在；后续工具轮原样回放
            thinking_blocks=thinking_blocks,
            thinking_secs=round(think_secs, 1) or None,
            output_tokens=call_out or None,
            gen_secs=round(call_secs, 4) or None,
            tool_calls=calls,
        )
        history.append(_tag_actor(assistant, actor))

        if not calls:
            if loop_ctx is None:
                yield ("done", {"reason": "stop", "iterations": iteration,
                                "usage": _usage_payload(usage_in, usage_out, usage_hit),
                                **_gen_payload(gen_tokens, gen_secs)})
                return
            # P2 长跑：无工具轮计入空转，连续达阈值才判定任务结束；
            # 未达阈值则下一轮带空转引导继续（最终回复已在 history 中）
            loop_ctx.idle_turns += 1
            idle_limit = int(getattr(loop_settings, "idle_turn_limit", 3) or 3)
            if loop_ctx.idle_turns >= idle_limit:
                yield ("done", {
                    "reason": "idle", "iterations": iteration,
                    "idle_turns": loop_ctx.idle_turns,
                    "finish_text": _IDLE_FINISH_TEXT,
                    "usage": _usage_payload(usage_in, usage_out, usage_hit),
                    **_gen_payload(gen_tokens, gen_secs),
                })
                return
            idle_nudge_next = True
            continue

        # 先判定本轮类型：纯联网轮只占 web 预算，纯其他轮只占通用预算
        call_names = {c.name for c in calls}
        web_round = bool(call_names & WEB_TOOL_NAMES)
        other_round = bool(call_names - WEB_TOOL_NAMES)

        # 预算检查：上一轮结束后某类可能已触顶。
        # 上限只拦截同类工具的下一轮调用——已用满 N 轮后模型仍可直接给出最终回复；
        # 纯另一类工具的调用也不受影响（两套预算不共享）。
        cap_reason = None
        cap_message = ""
        # P2 长跑跳过双预算封顶（由强制汇报/空转自停/滚动压缩兜底）
        if loop_ctx is not None:
            pass
        elif other_round and general_used >= settings.max_iterations:
            cap_reason = "max_iterations"
            cap_message = f"已达到最大工具调用轮数（{settings.max_iterations}），停止执行"
        elif web_round and web_used >= web_limit:
            cap_reason = "max_web_iterations"
            cap_message = (f"已达到联网工具最大轮数（web_search/web_fetch 共 {web_limit} 轮），"
                           "停止执行")
        if cap_reason is not None:
            yield ("tool_calls", {"calls": [c.to_dict() for c in calls]})
            for call in calls:
                yield ("tool_start", {"id": call.id, "name": call.name,
                                      "arguments": call.arguments,
                                      "status_text": "已达到轮数上限"})
                yield ("tool_end", {"id": call.id, "name": call.name, "ok": False,
                                    "preview": cap_message})
                # 补 tool 消息占位：assistant 的 tool_calls 必须有对应 tool 消息，
                # 否则历史回灌给提供商时格式非法
                history.append(_tag_actor(
                    Message(role="tool", tool_call_id=call.id, name=call.name,
                            content=cap_message, ok=False),
                    actor))
            yield ("error", {"message": cap_message, "fatal": False})
            yield ("done", {"reason": cap_reason, "iterations": iteration,
                            "usage": _usage_payload(usage_in, usage_out, usage_hit),
                            **_gen_payload(gen_tokens, gen_secs)})
            return

        # 有工具调用：逐个串行执行，结果回灌历史后继续下一轮
        yield ("tool_calls", {"calls": [c.to_dict() for c in calls]})
        attr_changed = False
        for call in calls:
            attr_changed = attr_changed or (call.name == "update_attributes")
            yield (
                "tool_start",
                {
                    "id": call.id,
                    "name": call.name,
                    "arguments": call.arguments,
                    "status_text": _render_status(call),
                },
            )
            blocked = (allowed_tools is not None
                       and call.name not in allowed_tools)
            if blocked:
                # 模型可能从历史/幻觉回放未开放工具，执行期必须再校验一次
                result = ToolResult(
                    ok=False,
                    output="[权限不足] 该工具未对当前用户开放（功能开关或权限等级限制）",
                )
            elif extra_tools:
                result = await registry.execute(call, ctx, extras=extra_tools)
            else:
                result = await registry.execute(call, ctx)
            # 多图标记卡（如 search_pixiv 含十几行候选标记）需完整输出供前端解析，
            # 普通工具文本也只在 SSE 传输不落库，给到 4000 字符
            preview = (result.output or "")[:4000]
            yield (
                "tool_end",
                {"id": call.id, "name": call.name, "ok": result.ok, "preview": preview},
            )
            tool_images = None
            if result.meta and _provider_supports_vision(provider):
                tool_images = _meta_images(result.meta)
            history.append(
                _tag_actor(
                    Message(
                        role="tool",
                        tool_call_id=call.id,
                        name=call.name,
                        content=result.output,
                        ok=result.ok,
                        images=tool_images,
                    ),
                    actor,
                )
            )

        # 属性被修改后，把最新属性值推给前端
        if attr_changed and "attributes" in ctx.services:
            yield ("attributes", {"attributes": ctx.services["attributes"].get_all()})

        # 本轮执行完再计数：上限在下一轮同类工具调用时才拦截
        if other_round:
            general_used += 1
        if web_round:
            web_used += 1
        pending_nudge = True  # 下轮（拿工具结果续写）追加提示，不写进 history

        # ---------- P2 长跑：推进轮次状态、检测 loop_finish ----------
        if loop_ctx is not None:
            loop_ctx.idle_turns = 0
            loop_ctx.since_spoke += 1
            loop_ctx.total_rounds += 1
            yield ("loop_progress", {
                "rounds": loop_ctx.total_rounds,
                "compacts": loop_ctx.compacts,
                "since_spoke": loop_ctx.since_spoke,
            })
            finish_call = next(
                (c for c in calls if c.name == "loop_finish"), None
            )
            if finish_call is not None:
                tool_msg = next(
                    (m for m in reversed(history)
                     if getattr(m, "role", "") == "tool"
                     and getattr(m, "tool_call_id", "") == finish_call.id),
                    None,
                )
                loop_ctx.finish_text = getattr(tool_msg, "content", "") or ""
                loop_ctx.finished = True
                yield ("done", {
                    "reason": "loop_finish", "iterations": iteration,
                    "usage": _usage_payload(usage_in, usage_out, usage_hit),
                    **_gen_payload(gen_tokens, gen_secs),
                })
                return


def _usage_payload(usage_in: int, usage_out: int, usage_hit: int = 0) -> Dict[str, int]:
    return {
        "prompt_tokens": usage_in,
        "completion_tokens": usage_out,
        "total_tokens": usage_in + usage_out,
        "cached_tokens": usage_hit,
    }


def _gen_payload(tokens: int, secs: float) -> Dict[str, Any]:
    """输出速度展示用：主对话调用的输出 token 与流式总耗时（秒）。

    厂商未上报用量或调用被中断时返回空，前端据此隐藏 tok/s。
    """
    if tokens <= 0 or secs <= 0:
        return {}
    return {"gen_tokens": int(tokens), "gen_secs": round(float(secs), 4)}
