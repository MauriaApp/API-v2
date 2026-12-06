import { FastifyInstance } from "fastify";
import { LearningCredentialsRequest } from "../../../types/learning";
import { credentialKey } from "../../../utils/credential-key";
import { withLearningSession } from "../learning";
import Sentry from "@sentry/node";

/**
 * Shared handler for the data routes: run the flow against the cached Moodle
 * session of the (email, password) pair, map a missing/stale session to the
 * `learningLoginRequired` sentinel (the Webapp opens the A2F modal on it), and
 * let real errors hit the 500 shape.
 *
 * The session is looked up by a digest of the credentials, never by the email
 * alone: keyed by email, anyone knowing an address would read that student's
 * courses and files for the whole TTL of their session.
 */
export async function learningDataRequest<T>(
    credentials: LearningCredentialsRequest,
    flow: Parameters<typeof withLearningSession<T>>[1]
): Promise<
    | { success: true; data: T }
    | { success: false; error: "learningLoginRequired" }
    | { success: false; error: string }
> {
    try {
        const result = await withLearningSession<T>(
            credentialKey(credentials.email, credentials.password),
            flow
        );
        if (!result.ok) {
            return { success: false, error: result.error };
        }
        return { success: true, data: result.data };
    } catch (error) {
        Sentry.captureException(error);
        return {
            success: false,
            error:
                error instanceof Error ? error.message : "Unknown error",
        };
    }
}

export async function learningCoursesRoute(fastify: FastifyInstance) {
    fastify.post<{ Body: LearningCredentialsRequest }>(
        "/learning/courses",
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
                                type: "array",
                                items: {
                                    type: "object",
                                    properties: {
                                        id: { type: "number" },
                                        name: { type: "string" },
                                        shortname: { type: "string" },
                                        url: { type: "string" },
                                    },
                                },
                            },
                        },
                    },
                },
            },
        },
        async (request) =>
            learningDataRequest(request.body, (learning) =>
                learning.getCourses()
            )
    );
}
