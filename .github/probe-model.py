# Probe only: the smallest OpenAI-compatible server the stack's model registry accepts.
import json, http.server
class H(http.server.BaseHTTPRequestHandler):
    def _send(self, obj):
        b = json.dumps(obj).encode(); self.send_response(200)
        self.send_header("content-type", "application/json"); self.send_header("content-length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_GET(self):
        self._send({"object": "list", "data": [{"id": "canned", "object": "model", "owned_by": "probe"}]})
    def do_POST(self):
        self.rfile.read(int(self.headers.get("content-length") or 0))
        self._send({"id": "x", "object": "chat.completion", "model": "canned", "choices": [{"index": 0, "message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}]})
    def log_message(self, *a): pass
http.server.ThreadingHTTPServer(("0.0.0.0", 8099), H).serve_forever()
