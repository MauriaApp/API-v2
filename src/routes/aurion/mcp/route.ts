/**
 * MCP connection routes.
 *
 * POST /aurion/mcp/url     — verifies the credentials, then returns the
 *                            permanent connection URL an AI client can be given.
 *                            The whole identity lives inside the URL because the
 *                            providers accept nothing else from a self-serve
 *                            custom connector: ChatGPT has no header field at
 *                            all, and Anthropic refuses tokens in query strings
 *                            while still supporting an authless server.
 * POST /aurion/mcp/:blob   — the MCP endpoint itself (Streamable HTTP, stateless).
 *                            Decrypting the path *is* the authentication.
 * GET|DELETE /aurion/mcp/:blob — 405: no server-initiated stream, no session to
 *                            delete. Answering explicitly beats a 404 that reads
 *                            like a broken URL.
 *
 * Safety rails, in the order a request meets them: the encryption key must be
 * configured, the `Origin` header must be absent or allowlisted (anti
 * DNS-rebinding — the global `@fastify/cors` `origin: true` is the opposite of
 * what this endpoint wants), the blob must decrypt, and the identity must stay
 * under its own rate limit.
 */

import { FastifyInstance, FastifyReply } from "fastify";
import Sentry from "@sentry/node";
import { SessionManager, AurionAuthError } from "../utils/session-manager";
import {
    decryptMcpPayload,
    encryptMcpPayload,
    hashEmail,
    isMcpKeyAvailable,
    McpPayloadError,
    normalizeEmail,
} from "../utils/mcp-crypto";
import { handleMessage } from "./mcp-server";
import { consume } from "./utils/rate-limit";
import { IdRequest } from "../../../types/aurion";

const MCP_BASE_URL = process.env.MCP_BASE_URL ?? "https://mauria-api.fly.dev";

/**
 * Origins allowed to post to the MCP endpoint, comma-separated. Empty by
 * default: MCP clients call server-to-server and send no `Origin` at all, so a
 * request that carries one is a browser, and no browser needs this endpoint.
 */
const ALLOWED_ORIGINS = (process.env.MCP_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

function originAllowed(origin: string | undefined): boolean {
    if (origin === undefined) {
        return true;
    }
    return ALLOWED_ORIGINS.includes(origin);
}

/** The smallest valid JSON-RPC error, used for transport-level failures. */
function rpcError(code: number, message: string) {
    return { jsonrpc: "2.0", id: null, error: { code, message } };
}

export async function mcpRoute(fastify: FastifyInstance) {
    fastify.post<{ Body: IdRequest }>(
        "/aurion/mcp/url",
        {
            schema: {
                description:
                    "Vérifie les identifiants Aurion puis renvoie l'URL permanente de connexion MCP, à coller dans un client IA. L'URL ne se révoque pas : elle ne casse qu'au changement du mot de passe Aurion, et il faut alors en générer une nouvelle.",
                body: {
                    type: "object",
                    properties: {
                        email: { type: "string" },
                        password: { type: "string" },
                    },
                    required: ["email", "password"],
                },
                response: {
                    200: {
                        type: "object",
                        properties: {
                            success: { type: "boolean" },
                            url: { type: "string" },
                        },
                        required: ["success", "url"],
                    },
                    500: {
                        type: "object",
                        properties: {
                            success: { type: "boolean" },
                            error: { type: "string" },
                        },
                        required: ["success", "error"],
                    },
                },
            },
        },
        async (request, reply) => {
            if (!isMcpKeyAvailable()) {
                return reply.status(503).send({
                    success: false,
                    error: "MCP_ENC_KEY manquante côté serveur",
                });
            }

            // Verify the credentials for real before handing out an URL: it is
            // permanent and undeletable, so one distributed with a wrong
            // password inside would be dead on arrival. Canonicalise the email
            // first, since the canonical form is what the URL will carry.
            const email = normalizeEmail(request.body.email);
            const sessionManager = new SessionManager();
            try {
                await sessionManager.login(
                    email,
                    request.body.password,
                    { force: true }
                );
            } catch (error) {
                if (error instanceof AurionAuthError) {
                    return reply.status(500).send({
                        success: false,
                        error: "Identifiants Aurion invalides",
                    });
                }
                Sentry.captureException(error);
                return reply.status(500).send({
                    success: false,
                    error:
                        error instanceof Error
                            ? error.message
                            : "Unknown error",
                });
            }

            const blob = encryptMcpPayload({
                email,
                password: request.body.password,
            });
            console.log(
                `[aurion-mcp] connection url generated (${hashEmail(email)})`
            );
            return {
                success: true,
                url: `${MCP_BASE_URL}/aurion/mcp/${blob}`,
            };
        }
    );

    fastify.post<{ Params: { blob: string }; Body: unknown }>(
        "/aurion/mcp/:blob",
        {
            schema: {
                description:
                    "Endpoint MCP (Streamable HTTP, sans session). Le blob du chemin porte l'identité chiffrée : le déchiffrer est l'authentification. Répond en JSON à initialize / tools/list / tools/call, 202 aux notifications.",
                params: {
                    type: "object",
                    properties: {
                        blob: {
                            type: "string",
                            description: "Charge chiffrée base64url",
                        },
                    },
                    required: ["blob"],
                },
            },
        },
        async (request, reply) => {
            if (!isMcpKeyAvailable()) {
                return reply
                    .status(503)
                    .send(
                        rpcError(
                            -32603,
                            "Serveur non configuré : MCP_ENC_KEY absente."
                        )
                    );
            }

            if (!originAllowed(request.headers.origin)) {
                return reply
                    .status(403)
                    .send(rpcError(-32600, "Origine non autorisée."));
            }

            let identity;
            try {
                identity = decryptMcpPayload(request.params.blob);
            } catch (error) {
                if (!(error instanceof McpPayloadError)) {
                    Sentry.captureException(error);
                }
                // Unreadable blob: the URL was mistyped, revoked by a key
                // rotation, or belongs to another surface. Nothing to salvage.
                return reply
                    .status(404)
                    .send(rpcError(-32600, "Lien de connexion invalide."));
            }

            const hashed = hashEmail(identity.email);
            if (!consume(hashed)) {
                console.warn(`[aurion-mcp] rate limit hit (${hashed})`);
                return reply
                    .status(429)
                    .send(
                        rpcError(
                            -32603,
                            "Trop d'appels pour ce compte. Réessayer dans une minute."
                        )
                    );
            }

            const outcome = await handleMessage(request.body, identity);
            if (outcome.status === 202) {
                return reply.status(202).send();
            }
            return reply.status(outcome.status).send(outcome.body);
        }
    );

    const methodNotAllowed = async (_request: unknown, reply: FastifyReply) => {
        reply.header("Allow", "POST");
        return reply
            .status(405)
            .send(
                rpcError(
                    -32601,
                    "Ce serveur MCP est sans session : seul POST est supporté."
                )
            );
    };

    fastify.get("/aurion/mcp/:blob", methodNotAllowed);
    fastify.delete("/aurion/mcp/:blob", methodNotAllowed);
}
