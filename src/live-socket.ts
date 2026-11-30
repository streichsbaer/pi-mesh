import { promises as fs } from "node:fs";
import net from "node:net";
import path from "node:path";
import { hasModelSelection } from "./model-selection.js";
import { DELIVERY_MODES, type DeliveryMode, type ModelSelection } from "./types.js";
import { ensurePrivateDir } from "./utils.js";

interface SocketSendRequest {
	id?: string;
	type: "send";
	sessionId: string;
	message: string;
	delivery?: DeliveryMode;
	modelSelection?: ModelSelection;
}

export interface LiveSocketSession {
	sessionId: string;
	isStreaming: boolean;
	waitForIdle: () => Promise<void>;
}

export interface SessionSocketServer {
	close: () => Promise<void>;
}

export interface StartSessionSocketOptions<TSession extends LiveSocketSession> {
	socketPath: string;
	getSession: () => TSession;
	deliverToSession: (session: TSession, message: string, delivery: DeliveryMode, accepted: () => void) => Promise<void>;
	applyModelSelection: (session: TSession, selection: ModelSelection | undefined) => Promise<void>;
	onRequestStart?: (session: TSession) => () => void;
	onStatus?: (session: TSession, status: "busy" | "idle" | "error", error?: string) => Promise<void> | void;
}

export async function startSessionSocket<TSession extends LiveSocketSession>(options: StartSessionSocketOptions<TSession>): Promise<SessionSocketServer> {
	await ensurePrivateDir(path.dirname(options.socketPath));
	await fs.rm(options.socketPath, { force: true }).catch(() => undefined);

	let queue = Promise.resolve();
	let closing = false;
	const clients = new Set<net.Socket>();
	const enqueue = (task: () => Promise<void>) => {
		queue = queue.then(task, task);
		void queue;
	};

	const server = net.createServer((socket) => {
		clients.add(socket);
		socket.once("close", () => clients.delete(socket));
		let buffer = "";
		socket.setEncoding("utf8");
		socket.on("error", () => undefined); // Keep the live session running if a client disconnects.
		socket.on("data", (chunk) => {
			buffer += chunk;
			while (true) {
				const newlineIndex = buffer.indexOf("\n");
				if (newlineIndex === -1) return;
				const line = buffer.slice(0, newlineIndex).trim();
				buffer = buffer.slice(newlineIndex + 1);
				if (!line) continue;

				let request: SocketSendRequest;
				try {
					request = JSON.parse(line) as SocketSendRequest;
					if (request.type !== "send" || typeof request.message !== "string" || !request.message || !request.sessionId) {
						throw new Error("Expected send request with sessionId and message");
					}
					if (request.delivery !== undefined && !DELIVERY_MODES.includes(request.delivery)) throw new Error("Unsupported delivery mode");
				} catch (error) {
					socket.end(`${JSON.stringify({ type: "response", success: false, error: (error as Error).message })}\n`);
					return;
				}

				enqueue(async () => {
					if (closing) { socket.destroy(); return; }
					let session: TSession;
					try {
						session = options.getSession();
						if (session.sessionId !== request.sessionId) throw new Error("Target session is no longer active in this TUI; rediscover sessions and retry.");
						if (hasModelSelection(request.modelSelection) && session.isStreaming) {
							throw new Error("Cannot change model or thinking level while target session is busy; wait until idle or send without model options.");
						}
						await options.applyModelSelection(session, request.modelSelection);
						if (options.getSession() !== session) throw new Error("Target session changed before delivery; rediscover sessions and retry.");
					} catch (error) {
						socket.end(`${JSON.stringify({ id: request.id, type: "response", success: false, error: (error as Error).message })}\n`);
						return;
					}
					let accept!: () => void;
					const accepted = new Promise<void>((resolve) => { accept = resolve; });
					// Serialize admission, then let later steering reach the running turn.
					void (async () => {
						let finishRequest: (() => void) | undefined;
						try {
							try {
								finishRequest = options.onRequestStart?.(session);
								await options.onStatus?.(session, "busy");
								if (closing) throw new Error("Session socket is closing.");
								await options.deliverToSession(session, request.message, request.delivery ?? "auto", accept);
								await session.waitForIdle();
							} finally {
								finishRequest?.();
							}
							await options.onStatus?.(session, "idle");
							socket.end(`${JSON.stringify({ id: request.id, type: "response", success: true })}\n`);
						} catch (error) {
							await options.onStatus?.(session, "error", (error as Error).message);
							socket.end(`${JSON.stringify({ id: request.id, type: "response", success: false, error: (error as Error).message })}\n`);
						} finally {
							accept();
						}
					})().catch((error) => {
						socket.end(`${JSON.stringify({ id: request.id, type: "response", success: false, error: (error as Error).message })}\n`);
					});
					await accepted;
				});
			}
		});
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(options.socketPath, () => {
			server.off("error", reject);
			resolve();
		});
	});

	return {
		close: () => {
			closing = true;
			const closed = new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
			for (const client of clients) client.destroy();
			return closed;
		},
	};
}

export async function sendToLiveSocket(
	socketPath: string,
	sessionId: string,
	message: string,
	delivery: DeliveryMode = "auto",
	modelSelection?: ModelSelection,
	timeoutMs = 0,
): Promise<void> {
	const id = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
	const request: SocketSendRequest = { id, type: "send", sessionId, message, delivery, modelSelection };

	await new Promise<void>((resolve, reject) => {
		const socket = net.createConnection(socketPath);
		let buffer = "";
		let settled = false;
		const timer = timeoutMs > 0
			? setTimeout(() => finish(new Error(`Socket request timed out after ${timeoutMs}ms`)), timeoutMs)
			: undefined;
		const finish = (error?: Error) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			if (error) reject(error);
			else resolve();
			socket.destroy();
		};

		socket.setEncoding("utf8");
		socket.once("connect", () => socket.write(`${JSON.stringify(request)}\n`));
		socket.once("error", (error) => finish(error));
		socket.once("end", () => finish(new Error("Socket closed before response")));
		socket.once("close", () => finish(new Error("Socket closed before response")));
		socket.on("data", (chunk) => {
			buffer += chunk;
			const newlineIndex = buffer.indexOf("\n");
			if (newlineIndex === -1) return;
			const line = buffer.slice(0, newlineIndex).trim();
			try {
				const response = JSON.parse(line) as { success?: boolean; error?: string };
				if (response.success) finish();
				else finish(new Error(response.error || "Socket request failed"));
			} catch (error) {
				finish(error as Error);
			}
		});
	});
}
