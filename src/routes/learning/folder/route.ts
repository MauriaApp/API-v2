import { FastifyInstance } from "fastify";
import { LearningFolderRequest } from "../../../types/learning";
import { learningDataRequest } from "../courses/route";

export async function learningFolderRoute(fastify: FastifyInstance) {
    fastify.post<{ Body: LearningFolderRequest }>(
        "/learning/folder",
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
                                type: "array",
                                items: {
                                    type: "object",
                                    properties: {
                                        name: { type: "string" },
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
                learning.getFolderContents(request.body.url)
            )
    );
}
