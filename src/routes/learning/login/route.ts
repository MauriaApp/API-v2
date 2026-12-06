import { FastifyInstance } from "fastify";
import { LearningCredentialsRequest } from "../../../types/learning";
import {
    LearningLoginAttemptError,
    pollLearningLogin,
    startLearningLogin,
} from "../utils/learning-attempts";
import { getCachedLearningSession } from "../utils/learning-session-cache";
import { credentialKey } from "../../../utils/credential-key";
import Sentry from "@sentry/node";

export async function learningLoginRoute(fastify: FastifyInstance) {
    /**
     * Start a Junia Learning login: drives the Microsoft credentials post
     * and the A2F push, then hands back the attempt id and the
     * number-matching code to display.
     */
    fastify.post<{ Body: LearningCredentialsRequest }>(
        "/learning/login/start",
        {
            schema: {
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
                            error: { type: "string" },
                            data: {
                                type: "object",
                                properties: {
                                    attemptId: { type: "string" },
                                    state: { type: "string" },
                                    code: { type: ["string", "null"] },
                                },
                            },
                        },
                    },
                },
            },
        },
        async (request) => {
            const { email, password } = request.body;
            // A cached Moodle session needs no login at all — but it is keyed
            // on the credentials, so a wrong password misses it and falls
            // through to the real login below.
            const key = credentialKey(email, password);
            if (getCachedLearningSession(key)) {
                console.log(
                    `[learning] login skipped, session cached (${key.slice(0, 12)})`
                );
                return {
                    success: true,
                    data: { attemptId: "", state: "approved", code: null },
                };
            }
            try {
                const attempt = await startLearningLogin(email, password);
                return { success: true, data: attempt };
            } catch (error) {
                if (error instanceof LearningLoginAttemptError) {
                    return { success: false, error: error.message };
                }
                Sentry.captureException(error);
                return {
                    success: false,
                    error:
                        error instanceof Error
                            ? error.message
                            : "Unknown error",
                };
            }
        }
    );

    /** One A2F poll. Approved means the Moodle session is ready. */
    fastify.get<{ Querystring: { attemptId: string } }>(
        "/learning/login/status",
        {
            schema: {
                querystring: {
                    type: "object",
                    properties: {
                        attemptId: { type: "string" },
                    },
                    required: ["attemptId"],
                },
                response: {
                    200: {
                        type: "object",
                        properties: {
                            success: { type: "boolean" },
                            data: {
                                type: "object",
                                properties: {
                                    state: { type: "string" },
                                    code: { type: ["string", "null"] },
                                    error: { type: ["string", "null"] },
                                },
                            },
                        },
                    },
                },
            },
        },
        async (request) => {
            const status = await pollLearningLogin(request.query.attemptId);
            return { success: true, data: status };
        }
    );
}
