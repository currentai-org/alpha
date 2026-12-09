"""The service's worker-thread limit."""

import app


def test_the_thread_pool_holds_more_calls_in_flight_than_anyios_default_forty():
    """Sandbox MCP calls and sync endpoints block a worker thread on the sandbox each; at anyio's default of 40 the
    41st call would wait for a thread while the sandbox had room. The lifespan raises the limit to THREADPOOL_TOKENS."""
    import asyncio

    import anyio.to_thread

    async def widened() -> float:
        app._widen_thread_pool()
        return anyio.to_thread.current_default_thread_limiter().total_tokens

    assert app.THREADPOOL_TOKENS > 40
    assert asyncio.run(widened()) == app.THREADPOOL_TOKENS
