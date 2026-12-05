import { FastifyInstance } from "fastify";
import { LearningResolveRequest } from "../../../types/learning";
import { learningDataRequest } from "../courses/route";

export async function learningResolveRoute(fastify: FastifyInstance) {
    fastify.post<{ Body: LearningResolveRequest }>(
        "/learning/resolve",
        {
            schema: {
                body: {
                    type: "object",
                    properties: {
                        email: { type: "string" },
                        password: { type: "string" },
                        url: { type: "string" },
                    },
                    required: ["email", "password", "url"],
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
                                    url: { type: "string" },
                                },
                            },
                        },
                    },
                },
            },
        },
        async (request) =>
            learningDataRequest(request.body.email, async (learning) => ({
                url: await learning.resolveActivity(request.body.url),
            }))
    );
}
