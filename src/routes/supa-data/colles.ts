import { FastifyInstance } from "fastify";
import { resolveColleGroup } from "./utils/colles-roster";
import {
    AurionAuthError,
    SessionManager,
} from "../aurion/utils/session-manager";

export async function collesGroupRoute(fastify: FastifyInstance) {
    fastify.post<{
        Body: { email: string; password: string; confirmedCpg?: boolean };
    }>(
        "/colles/group",
        {
            schema: {
                description:
                    "Resolves the caller's khôlles class and group from their Aurion " +
                    "email, without ever shipping the student roster to the client. "
                    + "The credentials are verified against Aurion first: the roster "
                    + "is personal data, so a bare email is not enough to read it. " +
                    "`confirmedCpg` must only be true when the caller has independently " +
                    "verified (e.g. from Aurion grade codes) that the student is CPG1/CPG2 " +
                    "— it relaxes matching from an exact full-name match to prefix matching.",
                body: {
                    type: "object",
                    properties: {
                        email: { type: "string" },
                        password: { type: "string" },
                        confirmedCpg: { type: "boolean" },
                    },
                    required: ["email", "password"],
                },
                response: {
                    200: {
                        type: "object",
                        properties: {
                            class: { type: "string", nullable: true },
                            group: { type: "string", nullable: true },
                        },
                        required: ["class", "group"],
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
            try {
                const match = await new SessionManager().run(
                    request.body.email,
                    request.body.password,
                    () =>
                        resolveColleGroup(
                            request.body.email,
                            request.body.confirmedCpg === true
                        )
                );
                return {
                    class: match?.class ?? null,
                    group: match?.group ?? null,
                };
            } catch (error) {
                if (error instanceof AurionAuthError) {
                    return reply.status(401).send({
                        success: false,
                        error: "Identifiants Aurion invalides",
                    });
                }
                return reply.status(500).send({
                    success: false,
                    error:
                        error instanceof Error
                            ? error.message
                            : "Unknown error",
                });
            }
        }
    );
}
