"""Offline tests for the Inspect provider in chat_api.py, against a fake conversation API. No network."""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

import httpx
import pytest
from inspect_ai.model import (
    ChatMessage,
    ChatMessageAssistant,
    ChatMessageSystem,
    ChatMessageUser,
    GenerateConfig,
)

sys.path.insert(0, str(Path(__file__).resolve().parent))
import chat_api


def test_the_final_answer_wins_over_streamed_tokens_and_junk_lines_are_skipped():
    lines = [
        json.dumps({"type": "stream", "token": "Hel"}),
        "not json",
        json.dumps({"type": "stream", "token": "lo"}),
        json.dumps({"type": "finalAnswer", "text": " Hello, world "}),
    ]
    assert chat_api.read_stream(lines) == "Hello, world"
    assert chat_api.read_stream(lines[:3]) == "Hello"


class FakeServer:
    """Just enough of the conversation API: sessions by cookie, conversations owned by a session."""

    def __init__(self) -> None:
        self.model_fetches = 0
        self.owner: dict[str, str] = {}
        self.sent: dict[str, list[str]] = {}
        self.deleted: list[str] = []
        self.opened_with: list[str] = []
        self.bodies: list[dict] = []

    async def handle(self, req: httpx.Request) -> httpx.Response:
        await asyncio.sleep(0)  # let concurrent callers interleave, as real I/O would
        sid = req.headers.get("cookie", "").partition("sid=")[2].partition(";")[0]
        if req.url.path == "/chat/api/models":
            self.model_fetches += 1
            await asyncio.sleep(0.01)
            new = f"s{self.model_fetches}"
            return httpx.Response(200, json=[{"id": "m"}], headers={"set-cookie": f"sid={new}; Path=/"})
        if req.url.path == "/chat/conversation" and req.method == "POST":
            cid = f"c{len(self.owner)}"
            self.owner[cid] = sid
            self.opened_with.append(json.loads(req.content)["model"])
            self.sent[cid] = []
            return httpx.Response(200, json={"conversationId": cid})
        cid = req.url.path.rsplit("/", 1)[1]
        if self.owner.get(cid) != sid:
            return httpx.Response(404, json={"message": "Conversation not found"})
        if req.method == "DELETE":
            self.deleted.append(cid)
            return httpx.Response(200)
        if req.method == "GET":
            # The persisted conversation, each answer carrying the timings the server recorded for it.
            messages = []
            for n, text in enumerate(self.sent[cid], start=1):
                messages.append({"from": "user", "content": text})
                answer = {"from": "assistant", "content": f"reply {n} to {text}", "timings": {"ttftMs": 100 * n}}
                if "decline me" in text:
                    # As develop stores an input-screen decline: moderation, and no timings at all.
                    del answer["timings"]
                    answer["moderation"] = {"kind": "content_policy", "flagged": True, "ruleLabel": "Privacy"}
                messages.append(answer)
            return httpx.Response(200, json={"json": {"messages": messages}})
        turn = json.loads(req.content.decode().split("\r\n\r\n", 1)[1].split("\r\n")[0])
        self.bodies.append(turn)
        text = turn["inputs"]
        self.sent[cid].append(text)
        body = json.dumps({"type": "finalAnswer", "text": f"reply {len(self.sent[cid])} to {text}"})
        return httpx.Response(200, content=body + "\n")


def _api(server: FakeServer) -> chat_api.ConversationAPI:
    api = chat_api.ConversationAPI("example.test", base_url="https://example.test")
    api.client = httpx.AsyncClient(base_url=api.base, transport=httpx.MockTransport(server.handle))
    return api


async def _gen(api: chat_api.ConversationAPI, messages: list) -> str:
    out = await api.generate(messages, [], "auto", GenerateConfig())
    return out.completion


def test_two_samples_starting_at_once_share_one_session():
    # Regression: each sample fetched the models list itself, minting two sessions, and the second
    # sample's conversation answered 404 under the other's cookie.
    server = FakeServer()
    api = _api(server)

    async def run() -> list[str]:
        return list(
            await asyncio.gather(
                _gen(api, [ChatMessageUser(content="a")]),
                _gen(api, [ChatMessageUser(content="b")]),
            )
        )

    assert asyncio.run(run()) == ["reply 1 to a", "reply 1 to b"]
    assert server.model_fetches == 1


def test_a_second_turn_goes_into_the_first_turns_conversation_and_cleanup_deletes_it():
    server = FakeServer()
    api = _api(server)

    async def run() -> None:
        system = ChatMessageSystem(content="ignored: the server owns its prompt")
        first = [system, ChatMessageUser(content="hola")]
        reply = await _gen(api, first)
        second: list[ChatMessage] = [*first, ChatMessageAssistant(content=reply), ChatMessageUser(content="again")]
        reply2 = await _gen(api, second)
        await api.forget([*second, ChatMessageAssistant(content=reply2)])

    asyncio.run(run())
    assert server.sent == {"c0": ["hola", "again"]}
    assert server.deleted == ["c0"]
    assert api.threads == {}


def test_two_conversations_with_the_same_transcript_each_keep_their_own_second_turn():
    # Twenty samples of one sentence all get the same fixed notice, so their transcripts are
    # identical. Keyed one conversation per transcript, the second overwrote the first, one second turn
    # was refused and the overwritten conversation was never deleted.
    server = FakeServer()
    api = _api(server)

    async def run() -> None:
        first: list[ChatMessage] = [ChatMessageUser(content="hola")]
        replies = await asyncio.gather(_gen(api, first), _gen(api, first))
        assert replies[0] == replies[1]
        done = await asyncio.gather(
            *(_gen(api, [*first, ChatMessageAssistant(content=r), ChatMessageUser(content="again")]) for r in replies)
        )
        for r, d in zip(replies, done):
            await api.forget([*first, ChatMessageAssistant(content=r), ChatMessageUser(content="again"), ChatMessageAssistant(content=d)])

    asyncio.run(run())
    assert server.sent == {"c0": ["hola", "again"], "c1": ["hola", "again"]}
    assert sorted(server.deleted) == ["c0", "c1"]
    assert api.threads == {}


def test_a_turn_that_follows_no_reply_this_provider_gave_is_refused():
    server = FakeServer()
    api = _api(server)
    stray = [ChatMessageUser(content="x"), ChatMessageAssistant(content="made up"), ChatMessageUser(content="y")]
    try:
        asyncio.run(_gen(api, stray))
    except ValueError as e:
        assert "no open conversation" in str(e)
    else:
        raise AssertionError("expected a refusal, not a new conversation")
    assert server.owner == {}


def test_the_served_model_and_backend_come_from_router_metadata():
    lines = [
        json.dumps({"type": "stream", "token": "Hi"}),
        json.dumps({"type": "routerMetadata", "model": "swiss-ai/apertus-v1.5-70b", "backend": "https://lane.example/v1"}),
        json.dumps({"type": "finalAnswer", "text": "Hi"}),
    ]
    assert chat_api.read_served(lines) == {"model": "swiss-ai/apertus-v1.5-70b", "backend": "https://lane.example/v1"}
    # No provenance header means no routerMetadata, and that is reported as absent, never as a guess.
    assert chat_api.read_served(lines[:1]) is None
    # A later frame with an empty model, such as the title call's assisted-by frame, keeps the model.
    title_frame = json.dumps({"type": "routerMetadata", "route": "", "model": "", "assistedBy": []})
    assert chat_api.read_served([*lines, title_frame]) == {
        "model": "swiss-ai/apertus-v1.5-70b",
        "backend": "https://lane.example/v1",
    }


def test_a_pinned_chat_model_opens_conversations_without_listing_models():
    server = FakeServer()
    api = _api(server)
    api.chat_model = "pinned/model"
    assert asyncio.run(_gen(api, [ChatMessageUser(content="a")])) == "reply 1 to a"
    # The listing is still fetched once for the session cookie, but its first entry is not what opens.
    assert server.opened_with == ["pinned/model"]
    assert server.model_fetches == 1


def test_each_turn_carries_its_own_answers_server_timings_not_the_first_ones():
    server = FakeServer()
    api = _api(server)

    async def run() -> list:
        first: list[ChatMessage] = [ChatMessageUser(content="hola")]
        one = await api.generate(first, [], "auto", GenerateConfig())
        second: list[ChatMessage] = [*first, ChatMessageAssistant(content=one.completion), ChatMessageUser(content="y?")]
        two = await api.generate(second, [], "auto", GenerateConfig())
        return [(o.metadata or {})["timing"]["server"] for o in (one, two)]

    assert asyncio.run(run()) == [{"ttftMs": 100}, {"ttftMs": 200}]


def test_a_turn_a_screen_declined_carries_its_stored_moderation_and_an_answered_one_carries_none():
    server = FakeServer()
    api = _api(server)

    async def run() -> list:
        first: list[ChatMessage] = [ChatMessageUser(content="decline me")]
        one = await api.generate(first, [], "auto", GenerateConfig())
        second: list[ChatMessage] = [*first, ChatMessageAssistant(content=one.completion), ChatMessageUser(content="ok")]
        two = await api.generate(second, [], "auto", GenerateConfig())
        return [(o.metadata or {})["moderation"] for o in (one, two)]

    declined, answered = asyncio.run(run())
    assert declined == {"kind": "content_policy", "flagged": True, "ruleLabel": "Privacy"}
    assert answered is None


STATUS_504 = json.dumps(
    {"type": "status", "status": "error", "statusCode": 504, "message": "The request took too long to respond. Please try again."}
)


class StallingServer(FakeServer):
    """Answers the word "stall" with the server's terminal error and no reply."""

    async def handle(self, req: httpx.Request) -> httpx.Response:
        res = await super().handle(req)
        if req.method == "POST" and req.url.path.startswith("/chat/conversation/") and self.sent[req.url.path.rsplit("/", 1)[1]][-1] == "stall":
            return httpx.Response(200, content=STATUS_504 + "\n")
        return res


def test_the_provider_carries_the_terminal_error_on_the_output():
    api = _api(StallingServer())
    out = asyncio.run(api.generate([ChatMessageUser(content="stall")], [], "auto", GenerateConfig()))
    assert out.completion == "" and (out.metadata or {})["terminal"]["status_code"] == 504
    ok = asyncio.run(api.generate([ChatMessageUser(content="fine")], [], "auto", GenerateConfig()))
    assert (ok.metadata or {})["terminal"] is None


def test_a_turn_carries_the_pages_default_search_setting_auto_unless_a_probe_asks_for_none():
    # A turn with no setting is read by the server as "off", the opposite of what a person with the
    # composer on its default sends, so a probe that left it out measured a search-off product
    #. An empty string is the explicit way to send none.
    server = FakeServer()
    default = _api(server)
    none = chat_api.ConversationAPI("example.test", base_url="https://example.test", web_search="")
    none.client = httpx.AsyncClient(base_url=none.base, transport=httpx.MockTransport(server.handle))
    asyncio.run(_gen(default, [ChatMessageUser(content="a")]))
    asyncio.run(_gen(none, [ChatMessageUser(content="b")]))
    assert server.bodies[0]["webSearchMode"] == "auto"
    assert "webSearchMode" not in server.bodies[1]
    with pytest.raises(ValueError):
        chat_api.ConversationAPI("example.test", base_url="https://example.test", web_search="sometimes")


def test_a_declined_search_is_not_a_search_only_an_engine_that_ran_counts():
    # `searched: false` is the gate deciding not to search (Message.ts); it must not read as one.
    assert chat_api.engines_queried({"search_attempt": {"searched": False}}) is False
    assert chat_api.engines_queried({"search_attempt": {"searched": True}}) is True
    assert chat_api.engines_queried({"web_search": {"query": "q", "sources": []}}) is True
    assert chat_api.engines_queried({}) is False


# A hosted preview honours `flags`/`eval_layers` only with the harness key, so a run that
# forces flags without the token would measure the unforced flags. The client refuses instead.
def test_fuzz_override_key_refuses_a_hosted_target_without_the_token(monkeypatch):
    monkeypatch.delenv("E2E_OTP_BYPASS_TOKEN", raising=False)
    with pytest.raises(ValueError, match="E2E_OTP_BYPASS_TOKEN"):
        chat_api.ConversationAPI("example.test", base_url="https://example.test", flags="x:true")


def test_fuzz_override_key_sends_the_token_as_its_own_cookie(monkeypatch):
    monkeypatch.setenv("E2E_OTP_BYPASS_TOKEN", "harness-secret")
    assert chat_api.fuzz_override_key("develop.aipotluck.org") == {"fuzz_override_key": "harness-secret"}


def test_fuzz_override_key_needs_no_token_for_a_local_server(monkeypatch):
    monkeypatch.delenv("E2E_OTP_BYPASS_TOKEN", raising=False)
    assert chat_api.fuzz_override_key("localhost") == {}
