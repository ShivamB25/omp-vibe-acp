import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEventStream, type Context, type SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { encodeInbandToolHistory, renderInbandToolPrompt, wrapInbandToolStream } from "@oh-my-pi/pi-ai/dialect";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const provider = "mistral-vibe";
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const cancelGraceMs = 2_000;

function promptBlocks(messages: Context["messages"], instructions: string, toolPrompt: string): acp.ContentBlock[] {
	const blocks: acp.ContentBlock[] = [];
	let text = instructions;
	for (const { role, content } of encodeInbandToolHistory(messages, "hermes")) {
		text += `${text ? "\n\n" : ""}${role}: `;
		if (typeof content === "string") text += content;
		else for (const part of content) {
			if (part.type === "text") text += part.text;
			else if (part.type === "image") {
				if (text) blocks.push({ type: "text", text });
				blocks.push({ type: "image", data: part.data, mimeType: part.mimeType });
				text = "";
			}
		}
	}
	if (toolPrompt) text += `${text ? "\n\n" : ""}${toolPrompt}`;
	if (text) blocks.push({ type: "text", text });
	return blocks;
}

async function runTurn(
	stream: AssistantMessageEventStream,
	message: AssistantMessage,
	context: Context,
	options: SimpleStreamOptions,
) {
	const { cwd = process.cwd(), signal, sessionId, providerSessionState: states } = options;
	const key = `${provider}:${sessionId ?? ""}`;
	const cached = states?.get(key);
	let session: Conversation | undefined;
	try {
		signal?.throwIfAborted();
		if (cached instanceof Conversation && cached.turn) throw new Error("A Vibe turn is already active for this session.");
		const previous = cached instanceof Conversation ? context.messages[cached.replyIndex] : undefined;
		if (cached instanceof Conversation && !cached.closed && cached.cwd === cwd &&
			previous?.role === "assistant" && previous.timestamp === cached.replyTime) {
			session = cached;
		} else {
			cached?.close();
			session = new Conversation(cwd, sessionId);
			states?.set(key, session);
		}

		const tools = context.tools ?? [];
		const instructions = (context.systemPrompt ?? []).join("\n\n");
		const toolPrompt = tools.length ? [
			"OMP tools are not Vibe's native tools. To call an OMP tool, send the following markup as literal reply text, outside any code fence. OMP executes the call after your reply ends. Do not try to invoke these names as native Vibe tools or report a result before OMP supplies it.",
			renderInbandToolPrompt(tools, "hermes"),
		].join("\n\n") : "";
		const prompt = promptBlocks(
			session.replyIndex < 0 ? context.messages : context.messages.slice(session.replyIndex + 1),
			instructions === session.instructions ? "" : instructions,
			toolPrompt,
		);
		const baseline = session.tokens;
		let tokens = baseline;
		const text = { type: "text" as const, text: "" };
		stream.push({ type: "start", partial: message });
		const result = await session.prompt(prompt, signal, update => {
			if (update.sessionUpdate === "usage_update") {
				message.usage.contextTokens = update.used;
				const { promptTokens, completionTokens, cachedTokens = 0 } = update._meta ?? {};
				if (typeof promptTokens === "number" && typeof completionTokens === "number" && typeof cachedTokens === "number") {
					const input = promptTokens - baseline.input;
					const output = completionTokens - baseline.output;
					const cacheRead = cachedTokens - baseline.cacheRead;
					message.usage = { ...message.usage, input: input - cacheRead, output, cacheRead, totalTokens: input + output };
					tokens = { input: promptTokens, output: completionTokens, cacheRead: cachedTokens };
				}
			}
			if (update.sessionUpdate !== "agent_message_chunk" || update.content.type !== "text") return;
			if (!message.content.length) {
				message.content.push(text);
				stream.push({ type: "text_start", contentIndex: 0, partial: message });
			}
			text.text += update.content.text;
			stream.push({ type: "text_delta", contentIndex: 0, delta: update.content.text, partial: message });
		});
		if (result.stopReason === "cancelled") throw new DOMException("Vibe cancelled the turn", "AbortError");
		signal?.throwIfAborted();
		if (result.stopReason === "refusal") throw new Error(text.text || "Vibe refused the request");
		if (message.content.length) stream.push({ type: "text_end", contentIndex: 0, content: text.text, partial: message });
		session.tokens = tokens;
		session.instructions = instructions;
		session.replyIndex = context.messages.length;
		session.replyTime = message.timestamp;
		message.stopReason = result.stopReason === "end_turn" ? "stop" : "length";
		stream.push({ type: "done", reason: message.stopReason, message });
	} catch (error) {
		session?.close();
		if (states?.get(key) === session) states?.delete(key);
		message.stopReason = signal?.aborted || (error instanceof Error && error.name === "AbortError") ? "aborted" : "error";
		message.errorMessage = error instanceof Error ? error.message : String(error);
		stream.push({ type: "error", reason: message.stopReason, error: message });
	} finally {
		if (!states) session?.close();
		stream.end();
	}
}

export default function register(pi: ExtensionAPI) {
	pi.registerProvider(provider, {
		api: "mistral-vibe-acp",
		baseUrl: "https://vibe-acp.invalid/",
		apiKey: "local-vibe-acp",
		models: [{
			id: "vibe", name: "Mistral Vibe (ACP)", input: ["text", "image"], reasoning: false,
			contextWindow: 128000, maxTokens: 16000, cost,
		}],
		streamSimple(model, context, options = {}) {
			const stream = createAssistantMessageEventStream();
			const output = context.tools?.length ? wrapInbandToolStream(stream, context.tools, "hermes", undefined, false) : stream;
			void runTurn(stream, {
				role: "assistant", api: model.api, provider: model.provider, model: model.id,
				content: [], stopReason: "stop", timestamp: Date.now(),
				usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
			}, context, options);
			return output;
		},
	});
}

class Conversation {
	readonly connection: acp.ClientConnection;
	readonly child;
	#closing = false;
	#supportsImages = false;
	sessionId?: string;
	turn?: { update: (update: acp.SessionUpdate) => void; signal: AbortSignal | undefined };
	replyIndex = -1;
	replyTime = 0;
	instructions = "";
	tokens = { input: 0, output: 0, cacheRead: 0 };

	constructor(readonly cwd: string, readonly owner: string | undefined) {
		const command = process.env.VIBE_ACP_PATH || "vibe-acp";
		const executable = Bun.which(command);
		if (!executable) throw new Error(`Cannot find ${command}. Install Mistral Vibe or set VIBE_ACP_PATH.`);
		const child = this.child = spawn(executable, [], {
			cwd,
			detached: process.platform !== "win32",
			stdio: ["pipe", "pipe", "ignore"],
			env: {
				...process.env,
				VIBE_DISABLED_TOOLS: '["*"]',
				VIBE_ENABLE_MCP: "false",
				VIBE_ENABLE_CONNECTORS: "false",
				VIBE_ENABLE_SUBAGENTS: "false",
			},
		});
		const app = acp.client({ name: "omp-vibe-acp" });
		app.onNotification("session/update", ({ params }) => {
			if (params.sessionId === this.sessionId) this.turn?.update(params.update);
		});
		app.onRequest("session/request_permission", async ({ params }) => {
			if (!this.turn || this.turn.signal?.aborted || params.sessionId !== this.sessionId) {
				return { outcome: { outcome: "cancelled" } };
			}
			const choice = params.options.find(option => option.kind === "reject_once");
			return { outcome: choice ? { outcome: "selected", optionId: choice.optionId } : { outcome: "cancelled" } };
		});
		const stdout = Readable.toWeb(child.stdout) as unknown as Parameters<typeof acp.ndJsonStream>[1];
		this.connection = app.connect(acp.ndJsonStream(Writable.toWeb(child.stdin), stdout));
		child.on("error", error => this.connection.close(error));
		child.once("exit", (code, signal) => this.connection.close(new Error(`vibe-acp exited (${signal ?? code})`)));
		void this.connection.closed.then(() => this.close());
	}

	get closed() {
		return this.connection.signal.aborted;
	}

	async prompt(prompt: acp.ContentBlock[], signal: AbortSignal | undefined, update: (u: acp.SessionUpdate) => void) {
		const { agent } = this.connection;
		let pendingSession: string | undefined;
		let forceClose: NodeJS.Timeout | undefined;
		const abort = () => {
			if (!pendingSession) {
				this.close();
				return;
			}
			forceClose = setTimeout(() => this.close(), cancelGraceMs).unref();
			void agent.notify("session/cancel", { sessionId: pendingSession }).catch(() => this.close());
		};
		signal?.addEventListener("abort", abort, { once: true });
		this.turn = { update, signal };
		try {
			const setup = { cancellationSignal: AbortSignal.timeout(30_000), stopWaitingOnCancel: true };
			if (!this.sessionId) {
				const initialized = await agent.request("initialize", { protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} }, setup);
				this.#supportsImages = initialized.agentCapabilities?.promptCapabilities?.image === true;
				const session = await agent.request("session/new", { cwd: this.cwd, mcpServers: [] }, setup);
				this.sessionId = session.sessionId;
				if (!session.modes?.availableModes.some(mode => mode.id === "ask")) throw new Error("Vibe must offer ask mode.");
				await agent.request("session/set_mode", { sessionId: this.sessionId, modeId: "ask" }, setup);
			}
			if (!this.#supportsImages && prompt.some(block => block.type === "image")) {
				throw new Error("The Vibe agent does not support image prompts.");
			}
			const account = await agent.request<{ budget?: { usagePercentage: number; paygEnabled: boolean } }>(
				"_account/read", { sessionId: this.sessionId }, setup,
			);
			const budget = account.budget;
			if (!budget || !Number.isFinite(budget.usagePercentage) || budget.usagePercentage >= 100) {
				throw new Error("No available Vibe allowance. Check /usage in Vibe or sign in with vibe-acp --setup.");
			}
			if (budget.paygEnabled !== false) {
				throw new Error("Disable pay-as-you-go in Mistral before using this provider.");
			}
			signal?.throwIfAborted();
			pendingSession = this.sessionId;
			return await agent.request("session/prompt", { sessionId: pendingSession, prompt });
		} catch (error) {
			if (error instanceof acp.RequestError && error.code === acp.RequestError.authRequired().code) {
				throw new Error("Sign in with vibe-acp --setup.");
			}
			throw error;
		} finally {
			clearTimeout(forceClose);
			signal?.removeEventListener("abort", abort);
			this.turn = undefined;
		}
	}

	close() {
		if (this.#closing) return;
		this.#closing = true;
		this.connection.close();
		const { child } = this;
		if (!child.pid || child.killed) return;
		child.stdin.destroy();
		child.stdout.destroy();
		const pid = child.pid;
		const kill = (signal: NodeJS.Signals) => {
			try {
				if (process.platform === "win32") child.kill(signal);
				else process.kill(-pid, signal);
			} catch (error) {
				if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
			}
		};
		kill("SIGTERM");
		setTimeout(() => kill("SIGKILL"), 500).unref();
	}

	releaseSession(id: string) {
		if (id === this.owner) this.close();
	}
}
