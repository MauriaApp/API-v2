import { FastifyInstance } from "fastify";
import { getLearningProgress } from "../utils/learning-progress";

export async function learningProgressRoute(fastify: FastifyInstance) {
    /**
     * How far the scrape currently running for this student has come
     * (enrolment catalogue, course sections). The Webapp polls this while
     * its own request is in flight; `data` is null when nothing is running
     * or the flow just finished.
     */
    fastify.get<{ Querystring: { email: string } }>(
        "/learning/progress",
        {
            schema: {
                querystring: {
                    type: "object",
                    properties: {
                        email: { type: "string" },
                    },
                    required: ["email"],
                },
                response: {
                    200: {
                        type: "object",
                        properties: {
                            success: { type: "boolean" },
                            data: {
                                type: ["object", "null"],
                                properties: {
                                    phase: { type: "string" },
                                    done: { type: "number" },
                                    total: { type: "number" },
                                },
                            },
                        },
                    },
                },
            },
        },
        async (request) => {
            return {
                success: true,
                data: getLearningProgress(request.query.email),
            };
        }
    );
}
