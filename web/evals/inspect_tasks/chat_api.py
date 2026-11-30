"""An Inspect AI model provider for Alpha's own conversation API.

Any Inspect task can name a deployment as its model, and every turn goes through what a person on the
page gets: the server's prompt, screens, notices and routing, not a bare model call.

    inspect eval <task>.py --model aipotluck/alpha-develop.aipotluck.org -M flags=<flag>:true

The model name is the host. `-M flags=` forces PostHog flags through the `fuzz_override` cookie, the same
way the e2e specs do (helpers/flagOverride.ts); that cookie is inert where FUZZ_OVERRIDE_ENABLED is off
and hard-gated off in production. `-M chat_model=` pins the model a conversation opens with, instead of
the first one `/chat/api/models` lists. A Python caller may pass `cookies=` to start from a signed-in
session. `-M web_search=off|auto|always` sends that composer setting with every turn, as the page does.
It defaults to "auto", the page's own default, because a turn that carries none is read by the server as
"off" and twelve probes measured a search-off product that way; an empty string still sends
none. `-M timezone=` sends an IANA zone with every turn, as the page sends the browser's. Each output's `metadata["served"]` is the model and backend the
stream's `routerMetadata` named, or None when the lane sent no provenance, and `metadata["terminal"]` is
the server's terminal error for the turn, or None when it sent none. `metadata["finish"]` is how the
answer itself ended, from the stream's `finalAnswer` event: `final` (one arrived), `interrupted` (the server
stopped the turn before the model finished) and `truncated` (the model hit its token cap, finish_reason
"length"). `metadata["timing"]` holds
`first_token_ms` (None when no text arrived) and `total_ms`, both timed at this client, and `server`,
the turn's persisted `timings` as the server recorded them (None when they never landed).
`metadata["calculations"]`, `metadata["rungs"]`, `metadata["web_search"]` (the grounding stamp: query,
sources, asOf) and `metadata["search_attempt"]` (a search engaged that never grounded) are the persisted
answer's own fields, as are `metadata["moderation"]`
(the input screen) and `metadata["output_moderation"]` (the output screen); a screen declined only when
its `flagged` is true, since every screened turn stores one.

A turn is sent with a fresh random parent id. The server re-points an unknown parent to the
conversation's current leaf (messageTree.ts's stale-parent guard), which is the leaf a linear
conversation wants, so later turns carry the earlier ones as context.

The API is stateful, where Inspect hands a provider the whole transcript on every call. So each
conversation is filed under the transcript that produced it: a call whose history matches a filed
transcript sends only its last user message into that conversation, and a call with no history opens a
new one. `forget()` deletes a sample's conversation; call it from `Task(cleanup=...)` (see `cleanup`
below), and `aclose()` deletes whatever a failed sample left behind.

A turn is never retried. A retry after the server accepted the message would put the message into the
conversation twice, and the next turn would be scored against a transcript nobody wrote.
"""

from __future__ import annotations

import asyncio
import json
import os
import time
import uuid
from typing import Any
from urllib.parse import urlsplit

import httpx
from inspect_ai.model import (
    ChatMessage,
    ChatMessageSystem,
    ChatMessageUser,
    GenerateConfig,
    ModelAPI,
    ModelOutput,
    get_model,
    modelapi,
)
from inspect_ai.solver import Generate, TaskState, solver
from inspect_ai.tool import ToolChoice, ToolFunction, ToolInfo

Transcript = tuple[tuple[str, str], ...]

# The JS probes ran one conversation at a time against a shared preview; two keeps a run polite
# without making a 10-sample probe take ten serial minutes, and keeps per-turn latency comparable
# across runs. An explicit `max_connections` is also what switches Inspect's adaptive concurrency off.
MAX_CONNECTIONS = 2
TASK_CONFIG = GenerateConfig(max_connections=MAX_CONNECTIONS)


def transcript(messages: list[ChatMessage]) -> Transcript:
    """The conversation as the server holds it: user and assistant turns only. The system prompt is the
    server's own, so a system message on the Inspect side is never sent and never part of the key."""
    return tuple((m.role, m.text) for m in messages if m.role in ("user", "assistant"))


def read_stream(lines: list[str]) -> str:
    """The reply a turn's NDJSON stream carries: `finalAnswer` when the server sent one, else the
    concatenated `stream` tokens. Lines that are not JSON are skipped, as the web client does."""
    streamed: list[str] = []
    final: str | None = None
    for line in lines:
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        if not isinstance(ev, dict):
            continue
        if ev.get("type") == "stream" and isinstance(ev.get("token"), str):
            streamed.append(ev["token"])
        if ev.get("type") == "finalAnswer" and isinstance(ev.get("text"), str):
            final = ev["text"]
    return (final if final is not None else "".join(streamed)).strip()


async def forced_grade(judge: str, system: str, user: str, tool: ToolInfo, max_tokens: int = 400) -> dict:
    """One judge call constrained to `tool`'s schema, returning its arguments. `system` and the tool are
    the prefix shared by every call in a run, so `cache_prompt` bills them once."""
    out = await get_model(judge, config=GenerateConfig(max_tokens=max_tokens, cache_prompt=True)).generate(
        [ChatMessageSystem(content=system), ChatMessageUser(content=user)],
        tools=[tool],
        tool_choice=ToolFunction(name=tool.name),
    )
    calls = out.message.tool_calls or []
    if not calls:
        raise RuntimeError(f"judge returned no {tool.name} call")
    return dict(calls[0].arguments)


def engines_queried(md: dict) -> bool:
    """Whether a search engine actually ran this turn: a grounded `web_search`, or a `search_attempt`
    whose `searched` is true. A `search_attempt` with `searched: false` is the gate deciding not to search
    (Message.ts), so it is a non-event and never counts."""
    attempt = md.get("search_attempt")
    return bool(md.get("web_search")) or (isinstance(attempt, dict) and attempt.get("searched") is True)


def read_served(lines: list[str]) -> dict[str, str] | None:
    """The model and backend that actually served the turn, from the stream's `routerMetadata` event
   . None when no provenance header arrived, which is reported as absent and never guessed.

    Frames merge field by field, last non-empty wins, as the chat page's `mergeRouterMetadata` does: the
    title call's assisted-by frame (title.ts) carries `model: ""`, and when it arrived last a plain
    overwrite recorded a turn Bielik answered as served by nobody."""
    served = None
    for line in lines:
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        if isinstance(ev, dict) and ev.get("type") == "routerMetadata":
            served = served or {"model": "", "backend": ""}
            # `route` names the path that served ("agent" for agent mode); the model field names the
            # checkpoint behind it, so a probe that needs the path reads this and not the model.
            for field in ("model", "backend", "route"):
                if ev.get(field):
                    served[field] = str(ev[field])
    return served


def read_eval_layers(lines: list[str]) -> dict | None:
    """The layer switches a layer-test turn actually applied, from its `status: finished`
    event. None when the turn carried none, which for a turn that asked for some is a failure to report."""
    for line in lines:
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        if isinstance(ev, dict) and ev.get("type") == "status" and ev.get("status") == "finished":
            layers = ev.get("evalLayers")
            return layers if isinstance(layers, dict) else None
    return None


def read_terminal(lines: list[str]) -> dict | None:
    """The server's own account of why a turn ended badly: the first `status: error` event.
    A turn killed by the generation deadline sends one, so an empty reply that carries it is a reported
    stall, and one without it means the server never reached its error path. The first is kept, since a
    later one describes cleanup."""
    for line in lines:
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        if isinstance(ev, dict) and ev.get("type") == "status" and ev.get("status") == "error":
            code = ev.get("statusCode")
            return {
                "status_code": code if isinstance(code, int) else None,
                "message": ev.get("message") if isinstance(ev.get("message"), str) else "",
            }
    return None


def read_finish(lines: list[str]) -> dict[str, bool]:
    """How the turn's answer ended, from the last `finalAnswer` event (MessageUpdate.ts's
    MessageFinalAnswerUpdate). `final` is False when the stream closed with no final answer at all, which a
    person sees as an answer that stopped. `interrupted` is the server's own flag (a Stop, the generation
    deadline, the stuck-stream watchdog). `truncated` is the endpoint's read of finish_reason "length",
    which the conversation route also turns into the "Stopped at the length limit" notice."""
    finish = {"final": False, "interrupted": False, "truncated": False}
    for line in lines:
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        if isinstance(ev, dict) and ev.get("type") == "finalAnswer":
            finish = {
                "final": True,
                "interrupted": ev.get("interrupted") is True,
                "truncated": ev.get("truncated") is True,
            }
    return finish


def protection_bypass() -> dict[str, str]:
    """The header that lets a script past Vercel's deployment protection on a branch preview, when
    VERCEL_AUTOMATION_BYPASS_SECRET (Doppler alpha-chat preview) is in the environment."""
    secret = os.environ.get("VERCEL_AUTOMATION_BYPASS_SECRET", "").strip()
    return {"x-vercel-protection-bypass": secret} if secret else {}


def fault_inject(fault: str) -> dict[str, str]:
    """The headers that ask a preview to simulate one named fault (faultInjection.ts), e.g.
    `primary_lane_down` to have the backup lane serve. Without E2E_FAULT_INJECT_TOKEN (Doppler alpha-chat
    preview) this raises, since the server would ignore the fault and the run would measure the primary."""
    if not fault:
        return {}
    token = os.environ.get("E2E_FAULT_INJECT_TOKEN", "").strip()
    if not token:
        raise ValueError(f"fault={fault!r} needs E2E_FAULT_INJECT_TOKEN")
    return {"x-e2e-fault-inject": fault, "x-e2e-fault-inject-token": token}


def fuzz_override_key(hostname: str) -> dict[str, str]:
    """The cookie a hosted preview needs before it honours `flags` or `eval_layers` (flags.ts's
    fuzzOverrideAuthorized). A hosted target without E2E_OTP_BYPASS_TOKEN raises, since the
    run would otherwise measure the unforced flags."""
    token = os.environ.get("E2E_OTP_BYPASS_TOKEN", "").strip()
    if token:
        return {"fuzz_override_key": token}
    if hostname in ("localhost", "127.0.0.1"):
        return {}
    raise ValueError(
        f"{hostname} honours -M flags/eval_layers only with fuzz_override_key; set E2E_OTP_BYPASS_TOKEN"
    )


@modelapi(name="aipotluck")
def aipotluck() -> type[ModelAPI]:
    return ConversationAPI


class ConversationAPI(ModelAPI):
    def __init__(
        self,
        model_name: str,
        base_url: str | None = None,
        api_key: str | None = None,
        config: GenerateConfig = GenerateConfig(),
        flags: str = "",
        chat_model: str = "",
        web_search: str = "auto",
        agent_mode: str = "",
        timezone: str = "",
        cookies: dict[str, str] | None = None,
        eval_layers: str = "",
        preprompt: str = "",
        accept_language: str = "",
        fault: str = "",
        **model_args: Any,
    ) -> None:
        super().__init__(model_name=model_name, base_url=base_url, api_key=api_key, config=config)
        self.base = (base_url or f"https://{model_name}").rstrip("/")
        # `cookies` seeds the jar, e.g. with a signed-in session for a gate that skips anonymous visitors.
        cookies = {**(cookies or {}), **({"fuzz_override": flags} if flags else {})}
        # `-M eval_layers=` is the layer test's per-request switches as JSON.
        # Honoured only where the fuzz override is, so never on production.
        if eval_layers:
            cookies["eval_layers"] = eval_layers
        origin = urlsplit(self.base)
        if flags or eval_layers:
            cookies.update(fuzz_override_key(origin.hostname or ""))
        self.client = httpx.AsyncClient(
            base_url=self.base,
            # SvelteKit's CSRF check refuses a form POST whose Origin is not the site's own.
            # `-M accept_language=` is the browser's language list, which the app reads (replyLanguage.ts).
            headers={
                "origin": f"{origin.scheme}://{origin.netloc}",
                **({"accept-language": accept_language} if accept_language else {}),
                **protection_bypass(),
                # `-M fault=` names a simulated fault for every request (fault_inject).
                **fault_inject(fault),
            },
            cookies=cookies,
            timeout=httpx.Timeout(120.0, connect=15.0),
        )
        # `-M chat_model=` pins the model a conversation opens with; otherwise it is the first one
        # /chat/api/models lists.
        self.chat_model: str | None = chat_model or None
        # `-M preprompt=` opens every conversation with this text as its own instructions, the slot a
        # signed-in person's Personalization text takes over (effectivePreprompt).
        self.preprompt = preprompt
        if web_search not in ("", "off", "auto", "always"):
            raise ValueError(f"web_search must be off, auto or always, not {web_search!r}")
        self.web_search = web_search
        # `-M agent_mode=on` sends every turn with agent mode on; empty sends the
        # field as the page does when the person never touched it.
        if agent_mode not in ("", "off", "auto", "on"):
            raise ValueError(f"agent_mode must be off, auto or on, not {agent_mode!r}")
        self.agent_mode = agent_mode
        # `-M timezone=` sends an IANA zone with every turn, as the page sends the browser's own; empty
        # sends none, which the server reads as UTC.
        self.timezone = timezone
        self.session: bool = False
        self.session_lock = asyncio.Lock()
        # A list per transcript, because samples that send the same sentence and get the same fixed reply
        # have identical transcripts. Such conversations are interchangeable, so a turn may
        # continue any one of them; one id per key let the second overwrite the first.
        self.threads: dict[Transcript, list[str]] = {}

    def max_connections(self) -> int:
        # Only read when adaptive connections are off. They are on by default, and then Inspect ignores
        # this method and opens as many conversations as there are samples (32 at once, measured on
        # the layer test). Tasks therefore pin `TASK_CONFIG` too.
        return MAX_CONNECTIONS

    def should_retry(self, ex: Exception) -> bool:
        return False

    async def _model(self) -> str:
        # The first response mints the anonymous session cookie, and a conversation belongs to the
        # session that opened it. Two samples fetching this at once got two sessions, the jar kept the
        # later one, and the other sample's next turn answered 404 "Conversation not found".
        # A pinned model still fetches the list once, since that GET is what mints the one session.
        async with self.session_lock:
            if not self.session:
                res = await self.client.get("/chat/api/models")
                res.raise_for_status()
                models = res.json()
                self.session = True
                if self.chat_model is None:
                    self.chat_model = str(models[0].get("id") or models[0].get("name"))
        assert self.chat_model is not None
        return self.chat_model

    async def _open(self) -> str:
        body: dict[str, str] = {"model": await self._model()}
        if self.preprompt:
            body["preprompt"] = self.preprompt
        res = await self.client.post("/chat/conversation", json=body)
        res.raise_for_status()
        return str(res.json()["conversationId"])

    async def _send(
        self, conversation_id: str, text: str
    ) -> tuple[str, dict[str, str] | None, dict | None, dict, dict | None, dict[str, bool]]:
        turn: dict[str, Any] = {"inputs": text, "id": str(uuid.uuid4()), "is_retry": False}
        if self.web_search:
            turn["webSearchMode"] = self.web_search
        if self.agent_mode:
            turn["agentMode"] = self.agent_mode
        if self.timezone:
            turn["timezone"] = self.timezone
        data = json.dumps(turn)
        started = time.monotonic()
        first_token_ms: int | None = None
        async with self.client.stream(
            "POST", f"/chat/conversation/{conversation_id}", files={"data": (None, data)}
        ) as res:
            if res.status_code >= 400:
                body = (await res.aread()).decode(errors="replace")
                raise RuntimeError(f"POST turn -> HTTP {res.status_code}: {body[:300]}")
            lines = []
            async for line in res.aiter_lines():
                lines.append(line)
                if first_token_ms is None and read_stream([line]):
                    first_token_ms = round((time.monotonic() - started) * 1000)
            # Measured at this client, so it includes the network both ways: the wait a person has before
            # the first word, which is what the server's own ttftMs approximates from the inside.
            timing = {"first_token_ms": first_token_ms, "total_ms": round((time.monotonic() - started) * 1000)}
            return read_stream(lines), read_served(lines), read_terminal(lines), timing, read_eval_layers(lines), read_finish(lines)

    async def _server_answer(self, conversation_id: str, answer_index: int) -> dict | None:
        """The turn's persisted answer, read back before cleanup deletes the row. Its `timings`
        (MessageTimings.ts) are the server's own ttftMs, totalMs and turnPlanMs; its `moderation` and
        `outputModeration` hold the input and output screens' verdicts, a decline being `flagged`. The persist can trail the stream's end, so a
        stored answer with no timings yet is re-read a few times. An input-screen decline is stored with no
        timings at all, so the last answer read is returned even without them; None when none ever lands."""
        seen: dict | None = None
        for attempt in range(4):
            if attempt:
                await asyncio.sleep(1.0)
            try:
                res = await self.client.get(f"/chat/api/v2/conversations/{conversation_id}")
            except httpx.HTTPError:
                continue
            if res.status_code >= 400:
                return seen
            messages = (res.json().get("json") or {}).get("messages") or []
            answers = [m for m in messages if m.get("from") == "assistant"]
            if len(answers) > answer_index:
                answer = answers[answer_index]
                seen = answer
                if isinstance(answer.get("timings"), dict):
                    return answer
        return seen

    async def generate(
        self,
        input: list[ChatMessage],
        tools: list[ToolInfo],
        tool_choice: ToolChoice,
        config: GenerateConfig,
    ) -> ModelOutput:
        turns = transcript(input)
        if not turns or turns[-1][0] != "user":
            raise ValueError("the conversation API answers a user message; the transcript does not end in one")
        history = turns[:-1]
        if history:
            conversation_id = self._take(history)
            if conversation_id is None:
                raise ValueError("no open conversation holds this transcript; each turn must follow a reply this provider gave")
        else:
            conversation_id = await self._open()
        try:
            reply, served, terminal, timing, eval_layers, finish = await self._send(conversation_id, turns[-1][1])
        except BaseException:
            await self._delete(conversation_id)
            raise
        self.threads.setdefault((*turns, ("assistant", reply)), []).append(conversation_id)
        output = ModelOutput.from_content(model=self.model_name, content=reply)
        # This turn's answer is the conversation's Nth, N counting the user turns sent so far.
        stored = await self._server_answer(conversation_id, sum(1 for role, _ in turns if role == "user") - 1) or {}
        timing["server"] = stored.get("timings")
        # A screen's decline streams as an ordinary final answer, so only the stored message tells it apart.
        output.metadata = {
            "served": served,
            "terminal": terminal,
            # How the answer ended: a final answer arrived, and whether it was interrupted or hit the cap.
            "finish": finish,
            "timing": timing,
            "moderation": stored.get("moderation"),
            # The output screen's verdict on the generated answer; None when output screening did not run.
            "output_moderation": stored.get("outputModeration"),
            # The calculate calls code evaluated for this answer and the turn's routing rungs,
            # both as persisted; None when the stored answer carries none.
            "calculations": stored.get("calculations"),
            "rungs": stored.get("rungs"),
            "web_search": stored.get("webSearch"),
            "search_attempt": stored.get("searchAttempt"),
            # The groundcheck stage's outcome for this answer; None when the stage did not run.
            "groundcheck": stored.get("groundcheckNotice"),
            # The layer switches this turn applied; None when it carried none.
            "eval_layers": eval_layers,
            # What the honesty stream changed in this answer, as it stamped the message: cited
            # labels rewritten, links marked unverified, source text removed, and a grounded-bail
            # replacement. Each is None when that guard changed nothing or the stream did not run, and the
            # stored message is the only place the first two are kept.
            "label_notice": stored.get("labelNotice"),
            "url_notice": stored.get("urlNotice"),
            "source_notice": stored.get("sourceNotice"),
            "grounded_hedge_notice": stored.get("groundedHedgeNotice"),
            # What groundcheck did, a detector that never finished included; None when it stood down.
            "groundcheck_notice": stored.get("groundcheckNotice"),
            # An Agent-mode turn's agent-service task (taskId, machineId) as stored; None on other turns.
            "agent_run": stored.get("agentRun"),
            "conversation_id": conversation_id,
        }
        return output

    def _take(self, key: Transcript) -> str | None:
        ids = self.threads.get(key)
        if not ids:
            return None
        conversation_id = ids.pop()
        if not ids:
            del self.threads[key]
        return conversation_id

    async def _delete(self, conversation_id: str) -> None:
        try:
            res = await self.client.delete(f"/chat/conversation/{conversation_id}")
            ok = res.status_code < 400
        except httpx.HTTPError:
            ok = False
        if not ok:
            print(f"cleanup failed; delete conversation {conversation_id} on {self.base} by hand")

    async def forget(self, messages: list[ChatMessage]) -> None:
        """Delete the conversation behind this transcript, if this provider opened one."""
        conversation_id = self._take(transcript(messages))
        if conversation_id:
            await self._delete(conversation_id)

    async def aclose(self) -> None:
        for ids in list(self.threads.values()):
            for conversation_id in ids:
                await self._delete(conversation_id)
        self.threads.clear()
        await self.client.aclose()


@solver
def one_turn():
    """One generate, with the turn's output metadata (`served`, `web_search`, `calculations`…) kept on the
    sample as `metadata["turn"]` for the scorer."""

    async def solve(state: TaskState, generate: Generate) -> TaskState:
        state = await generate(state)
        state.metadata["turn"] = state.output.metadata or {}
        return state

    return solve


async def cleanup(state: TaskState) -> None:
    """`Task(cleanup=cleanup)`: delete the sample's conversation once it is scored, as the JS probes did
    in a `finally`. A no-op for any other provider."""
    api = get_model().api
    if isinstance(api, ConversationAPI):
        await api.forget(state.messages)
