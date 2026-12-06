import { FastifyInstance } from "fastify";
import {
    PalantirEntityKind,
    PalantirSearchRequest,
} from "../../../types/palantir";
import { getStatus, search } from "../utils/palantir-index";
import { verifyAurionSession } from "../utils/require-session";
import { statusSchema } from "../status/route";

const ALL_KINDS: PalantirEntityKind[] = ["room", "group"];

export async function palantirSearchRoute(fastify: FastifyInstance) {
    fastify.post<{ Body: PalantirSearchRequest }>(
        "/palantir/search",
        {
            schema: {
                description:
                    "Recherche une salle ou un groupe/classe dans l'index Palantir. L'index est moissonné hebdomadairement par un harvester externe et publié via /palantir/publish ; cette route ne fait que lire.",
                body: {
                    type: "object",
                    properties: {
                        email: { type: "string" },
                        password: { type: "string" },
                        q: { type: "string" },
                        kinds: {
                            type: "array",
                            items: {
                                type: "string",
                                enum: ALL_KINDS,
                            },
                            description:
                                "Types à retourner. Tous par défaut.",
                        },
                        limit: { type: "number", default: 30 },
                    },
                    required: ["email", "password", "q"],
                },
                response: {
                    200: {
                        type: "object",
                        properties: {
                            success: { type: "boolean" },
                            data: {
                                type: "object",
                                properties: {
                                    results: {
                                        type: "array",
                                        items: {
                                            type: "object",
                                            properties: {
                                                kind: {
                                                    type: "string",
                                                    enum: ALL_KINDS,
                                                },
                                                id: { type: "string" },
                                                label: { type: "string" },
                                                detail: { type: "string" },
                                                type: { type: "string" },
                                                count: { type: "number" },
                                            },
                                            required: [
                                                "kind",
                                                "id",
                                                "label",
                                                "detail",
                                                "type",
                                                "count",
                                            ],
                                        },
                                    },
                                    status: statusSchema,
                                },
                                required: ["results", "status"],
                            },
                        },
                        required: ["success", "data"],
                    },
                },
            },
        },
        async (request, reply) => {
            const refused = await verifyAurionSession(
                request.body.email,
                request.body.password
            );
            if (refused) {
                return reply
                    .status(refused.status)
                    .send({ success: false, error: refused.error });
            }

            const { q, kinds, limit } = request.body;

            const wanted =
                kinds && kinds.length
                    ? kinds.filter((k) => ALL_KINDS.includes(k))
                    : ALL_KINDS;

            const results = search(
                q,
                wanted,
                Math.min(Math.max(limit ?? 30, 1), 100)
            );
            return { success: true, data: { results, status: getStatus() } };
        }
    );
}
