// CI only (.github/deploy-isolation.sh): the model behind the isolation check, an OpenAI-compatible server that
// answers with every marker the request holds, wherever it sits: the history, the system prompt, a tool result.
// A real model may leave out what it was given; this one can't, so another conversation's marker in a prompt
// always shows in the answer. It makes the two tool calls the spec's prompts ask for, and streams slowly enough
// that fifty turns overlap.
//
// ECHO_LEAK=1 breaks isolation on purpose: each answer also carries the newest marker of another conversation.
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';

const MODEL = 'mistral-large-2610';
const MARKER = /ISO[0-9A-F]{12}/g;
const PAUSE_MS = 150;
const WORDS = 'These are the storage box labels in what I was given, one after the other, and nothing else:'.split(' ');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const seen = [];

const textOf = (content) =>
	typeof content === 'string' ? content : (content ?? []).map((part) => part.text ?? '').join('\n');

/** The tool call the last user message asks for, if that tool is offered and hasn't answered yet. */
function toolCall({ messages, tools = [] }) {
	const last = messages.findLastIndex((m) => m.role === 'user');
	if (messages.slice(last + 1).some((m) => m.role === 'tool')) return null;
	const asked = textOf(messages[last]?.content);
	const offered = (name) => tools.map((t) => t.function?.name).find((n) => n === name || n?.endsWith(`__${name}`));
	const task = asked.match(/Call run_in_background with this task: ([\s\S]+)/)?.[1];
	if (task) return offered('run_in_background') ? { name: offered('run_in_background'), args: { task } } : null;
	const note = asked.match(/save a note named (\S+) in the workspace whose whole content is exactly (\S+?)\.(?:\s|$)/);
	if (!note || !offered('write_file')) return null;
	return { name: offered('write_file'), args: { path: note[1], content: note[2] } };
}

function answer(body) {
	const own = [...new Set(JSON.stringify(body.messages).match(MARKER) ?? [])];
	const other = process.env.ECHO_LEAK === '1' ? seen.findLast((m) => !own.includes(m)) : undefined;
	seen.push(...own);
	return [...WORDS, ...own, ...(other ? [other] : [])];
}

async function complete(body, res) {
	const base = { id: `chatcmpl-${randomUUID()}`, created: Math.floor(Date.now() / 1000), model: body.model ?? MODEL };
	const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
	const call = toolCall(body);
	const words = call ? [] : answer(body);
	const tool_calls = call && [
		{ index: 0, id: `call_${randomUUID().slice(0, 9)}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }
	];
	const finish_reason = call ? 'tool_calls' : 'stop';
	if (!body.stream) {
		const message = { role: 'assistant', content: words.join(' '), ...(call ? { tool_calls } : {}) };
		res.writeHead(200, { 'content-type': 'application/json' });
		res.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message, finish_reason }], usage }));
		return;
	}
	res.writeHead(200, { 'content-type': 'text/event-stream' });
	const send = (delta, reason = null, extra = {}) =>
		res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: reason }], ...extra })}\n\n`);
	send({ role: 'assistant', content: '' });
	if (call) send({ tool_calls });
	for (const word of words) {
		await sleep(PAUSE_MS);
		send({ content: `${word} ` });
	}
	send({}, finish_reason, { usage });
	res.end('data: [DONE]\n\n');
}

createServer(async (req, res) => {
	if (req.url.endsWith('/models')) {
		res.writeHead(200, { 'content-type': 'application/json' });
		res.end(JSON.stringify({ object: 'list', data: [{ id: MODEL, object: 'model', created: 0, owned_by: 'ci' }] }));
		return;
	}
	const chunks = [];
	for await (const chunk of req) chunks.push(chunk);
	try {
		await complete(JSON.parse(Buffer.concat(chunks)), res);
	} catch (e) {
		console.error(`${req.method} ${req.url}: ${e}`);
		if (!res.headersSent) res.writeHead(400);
		res.end();
	}
}).listen(4010, '0.0.0.0', () => console.log('echo model on 4010'));
