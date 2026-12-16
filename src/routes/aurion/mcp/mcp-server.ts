/**
 * The JSON-RPC layer of the MCP server: stateless, one message per HTTP POST.
 *
 * No session, no `Mcp-Session-Id`, no event stream: the URL itself names the
 * student, so a request needs nothing else to be served. That is what makes
 * several Fly machines interchangeable behind the same URL.
 *
 * Protocol versions: we answer `initialize` with the client's version when we
 * know it, otherwise with ours. A client that only speaks an older version
 * still gets a well-formed answer instead of a disconnect.
 */

import {
    isKnownTool,
    runTool,
    safeErrorMessage,
    TOOL_DEFINITIONS,
    type McpIdentity,
} from "./tools";

/** Newest first. `2025-06-18` is the current revision. */
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0] as string;

export const SERVER_INFO = {
    name: "mauria",
    title: "Mauria — Junia",
    version: "1.0.0",
};

/**
 * Routing text shown to the model once, at connect. It says which tool answers
 * which question and in what order to call them; the descriptions repeat the
 * essentials for clients that drop `instructions`.
 */
const INSTRUCTIONS =
    "Mauria exposes a Junia (Aurion) student's own academic data, read-only. " +
    "aurion_get_planning answers timetabling questions (courses, rooms, teachers, " +
    "free slots); pass a window for anything but 'this week'. aurion_get_grades " +
    "answers grade and average questions. aurion_get_absences answers attendance " +
    "questions. Each call may pay a multi-second Aurion login: call once, " +
    "then reason from that answer rather than calling again. " +
    "For Junia Learning documents: learning_find handles a title the student " +
    "names, learning_list_folder browses one level when they do not, and " +
    "learning_get_file_links turns the paths into public links. Aurion documents " +
    "work the same way: aurion_list_documents, then " +
    "aurion_get_document_links. Those tools return links, not contents: a client " +
    "with web access can fetch a link and read the file itself, others can only " +
    "hand the link to the student; activities (quiz, devoir, Wooclap) go through " +
    "learning_get_activity_links instead. campus_get_menu answers what is at the " +
    "restaurant today. For the campus association directory, " +
    "campus_find_associations searches by theme with several keywords and " +
    "campus_get_association then reads one in full. campus_get_status is for one " +
    "case only: another tool just failed and you need to know whether Aurion " +
    "itself is down, or the student asked. Do not call it as a warm-up.";

export type RpcOutcome = {
    status: number;
    body: unknown | null;
};

type RpcId = string | number | null;

function errorResponse(
    id: RpcId,
    code: number,
    message: string
): RpcOutcome {
    return { status: 200, body: { jsonrpc: "2.0", id, error: { code, message } } };
}

function resultResponse(id: RpcId, result: unknown): RpcOutcome {
    return { status: 200, body: { jsonrpc: "2.0", id, result } };
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Dispatch one JSON-RPC message. Notifications answer 202 with an empty body,
 * as the Streamable HTTP transport expects.
 */
export async function handleMessage(
    message: unknown,
    identity: McpIdentity
): Promise<RpcOutcome> {
    if (!isObject(message)) {
        return errorResponse(null, -32600, "Requête JSON-RPC invalide");
    }
    if (message.jsonrpc !== "2.0" || typeof message.method !== "string") {
        return errorResponse(
            (message.id as RpcId) ?? null,
            -32600,
            "Requête JSON-RPC invalide"
        );
    }

    const method = message.method;
    // A notification has no `id`: the spec forbids answering it at all.
    const isNotification = !("id" in message);
    const id = (message.id as RpcId) ?? null;
    const params = isObject(message.params) ? message.params : {};

    if (isNotification) {
        // notifications/initialized, notifications/cancelled, notifications/
        // progress: nothing to track in a stateless server.
        return { status: 202, body: null };
    }

    switch (method) {
        case "initialize": {
            const requested = params.protocolVersion;
            const protocolVersion =
                typeof requested === "string" &&
                SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
                    ? requested
                    : LATEST_PROTOCOL_VERSION;
            return resultResponse(id, {
                protocolVersion,
                capabilities: { tools: { listChanged: false } },
                serverInfo: SERVER_INFO,
                instructions: INSTRUCTIONS,
            });
        }

        case "ping":
            return resultResponse(id, {});

        case "tools/list":
            return resultResponse(id, { tools: TOOL_DEFINITIONS });

        case "tools/call": {
            const name = params.name;
            if (typeof name !== "string") {
                return errorResponse(id, -32602, "Paramètre `name` manquant");
            }
            if (!isKnownTool(name)) {
                return errorResponse(id, -32602, `Outil inconnu : ${name}`);
            }
            const args = isObject(params.arguments) ? params.arguments : {};
            try {
                const payload = await runTool(name, args, identity);
                return resultResponse(id, {
                    content: [
                        { type: "text", text: JSON.stringify(payload) },
                    ],
                });
            } catch (error) {
                // A tool failure is not a protocol failure: the model reads the
                // reason and can tell the student what to do.
                return resultResponse(id, {
                    content: [{ type: "text", text: safeErrorMessage(error) }],
                    isError: true,
                });
            }
        }

        default:
            return errorResponse(
                id,
                -32601,
                `Méthode non supportée : ${method}`
            );
    }
}
