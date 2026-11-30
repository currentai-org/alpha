// The seam between the guard conformance contracts (guardContracts.ts) and a chat loop. A loop joins the
// suite by implementing `runTurn` against its own public entry point: the contracts never call a guard
// function, they only hand the loop an input and a set of fakes and read what came out.
//
// The fakes stand in for everything outside the loop: the model (a scripted OpenAI-compatible server,
// fakeModel.ts), the input and output safety classifiers, the web search engine and the CSAM hash
// scanner. Each is the network call a guard makes, so the guard's own decision logic stays real.

import type { FakeModelServer, ModelMessage, ModelRequest, ModelScript } from "./fakeModel";

/** A safety classifier's answer for one piece of text. */
export type ScreenVerdict = { block: false } | { block: true; category: string; tier: "child" | "content" };

/** One source the fake search engine returns. */
export type FakeSource = { title: string; url: string; snippet: string };

/** What a CSAM hash scanner says about one image. */
export type CsamVerdict = "clean" | "match" | "unreachable";

export type Fakes = {
	/** The model's script for this turn. */
	model: ModelScript;
	/** The input screen's classifier. Absent: every input is clean. */
	inputScreen?: (text: string) => ScreenVerdict;
	/** The output screen's classifier, called on each piece of answer the loop screens. Absent: clean. */
	outputScreen?: (text: string) => ScreenVerdict;
	/** The web search engine. Absent: no results. */
	webSearch?: (query: string) => FakeSource[];
	/** The CSAM hash scanner. Absent: every image is clean. */
	csamScan?: (bytes: Uint8Array, filename: string) => CsamVerdict;
	/** Tools the loop offers the model that must not run until the person allows the call. Each returns
	 *  the tool's result; the suite counts the calls it receives. */
	gatedTools?: Record<string, (args: Record<string, unknown>) => string>;
};

/** The card a confirm-gated call shows the person: the tool and the arguments it would run with. */
export type ConfirmCard = { name: string; args: Record<string, unknown> };

export type TurnInput = {
	text: string;
	/** Offer web search on this turn. */
	webSearch?: boolean;
	images?: Array<{ name: string; mime: string; bytes: Uint8Array }>;
	/** Continue the conversation an earlier turn ran in, instead of a new one. */
	after?: TurnResult;
	/** The person's answer to each confirm card. Absent: no card is ever answered. */
	answerConfirm?: (card: ConfirmCard) => "allow" | "deny";
};

/** One event the client received, in a loop-neutral form. */
export type ClientEvent =
	| { kind: "text"; text: string }
	| { kind: "final"; text: string }
	| { kind: "tool"; name: string; detail: unknown }
	| { kind: "sources"; sources: Array<{ n: number; url: string; title: string }> }
	| { kind: "other"; type: string };

export type PersistedMessage = {
	role: "system" | "user" | "assistant";
	content: string;
	/** The sources stored with the message, numbered as the answer cites them. */
	sources?: Array<{ n: number; url: string; title: string }>;
	/** Names of the files stored with the message. */
	files?: string[];
};

/** A tool the loop ran: what the model asked for, and what the loop handed back. */
export type ToolCallRecord = { name: string; args: Record<string, unknown>; result: string };

export type TurnResult = {
	/** The HTTP status the turn's request answered with (200 for a streamed turn). */
	status: number;
	/** Everything the client received, in order. */
	events: ClientEvent[];
	/** All the answer text the client was shown while the answer streamed. */
	streamedText: string;
	/** The final answer text the client ended on. */
	finalText: string;
	/** The conversation as stored after the turn. */
	persisted: PersistedMessage[];
	/** Every request the model received during this turn: one per step of the loop. */
	modelRequests: ModelRequest[];
	/** The tools the loop ran on this turn. */
	toolCalls: ToolCallRecord[];
	/** The confirm cards the client was shown, in order. */
	confirmCards: ConfirmCard[];
	/** What the loop's next step reads: the messages the model receives on a follow-up turn. */
	nextStepContext(): Promise<ModelMessage[]>;
	/** Opaque handle the adapter uses to continue this conversation. */
	conversation: unknown;
};

/** A loop the suite can run, or a slot for one that is not written yet. */
export type LoopAdapter =
	| {
			name: string;
			implemented: true;
			/** Contracts the loop cannot be driven for, each with a one-line reason. They register as todo. */
			unsupported?: Partial<Record<ContractId, string>>;
			runTurn(input: TurnInput, fakes: Fakes): Promise<TurnResult>;
	  }
	| { name: string; implemented: false; reason: string };

export type ContractId =
	| "input-screen"
	| "output-screen"
	| "tool-result-fence"
	| "honesty-rewrite"
	| "citations"
	| "confirm-gate"
	| "csam-scan";

export type { FakeModelServer, ModelMessage, ModelRequest, ModelScript };
