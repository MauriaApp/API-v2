import { FastifyInstance } from "fastify";
import { LearningCourseRequest } from "../../../types/learning";
import { learningDataRequest } from "../courses/route";

export async function learningCourseRoute(fastify: FastifyInstance) {
    fastify.post<{ Body: LearningCourseRequest }>(
        "/learning/course",
        {
            schema: {
                body: {
                    type: "object",
                    properties: {
                        email: { type: "string" },
                        password: { type: "string" },
                        courseId: { type: "number" },
                    },
                    required: ["email", "password", "courseId"],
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
                                    id: { type: "number" },
                                    sections: {
                                        type: "array",
                                        items: {
                                            type: "object",
                                            properties: {
                                                name: { type: "string" },
                                                items: {
                                                    type: "array",
                                                    items: {
                                                        type: "object",
                                                        properties: {
                                                            id: { type: "number" },
                                                            name: { type: "string" },
                                                            type: { type: "string" },
                                                            url: { type: "string" },
                                                            text: { type: "string" },
                                                        },
                                                    },
                                                },
                                            },
                                        },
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
                learning.getCourseContents(request.body.courseId)
            )
    );
}
