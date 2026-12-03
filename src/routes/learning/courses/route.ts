import { FastifyInstance } from "fastify";
import { LearningCredentialsRequest } from "../../../types/learning";
import { withLearningSession } from "../learning";
import Sentry from "@sentry/node";

/**
 * Shared handler for the data routes: run the flow against the cached Moodle
 * session, map a missing/stale session to the `learningLoginRequired`
 * sentinel (the Webapp opens the A2F modal on it), and let real errors hit
 * the 500 shape.
 */
export async function learningDataRequest<T>(
    email: string,
    flow: Parameters<typeof withLearningSession<T>>[1]
): Promise<
    | { success: true; data: T }
    | { success: false; error: "learningLoginRequired" }
    | { success: false; error: string }
> {
    try {
        const result = await withLearningSession<T>(email, flow);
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
            learningDataRequest(request.body.email, (learning) =>
                learning.getCourses()
            )
    );
}
