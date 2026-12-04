"""Run the sandbox service under uvicorn.

    python serve.py                 # what the image runs; AGENT_HOST / AGENT_PORT override the bind
"""

import os

import app
import uvicorn

HOST = os.environ.get("AGENT_HOST", "0.0.0.0")
PORT = int(os.environ.get("AGENT_PORT", "8731"))
# Seconds uvicorn waits for open connections after a stop signal: bounds a client that never reads to the end.
GRACEFUL_SECS = int(os.environ.get("AGENT_GRACEFUL_SHUTDOWN_SECS", "10"))


def server(host: str = HOST, port: int = PORT) -> uvicorn.Server:
    return uvicorn.Server(uvicorn.Config(app.app, host=host, port=port, timeout_graceful_shutdown=GRACEFUL_SECS))


if __name__ == "__main__":
    server().run()
