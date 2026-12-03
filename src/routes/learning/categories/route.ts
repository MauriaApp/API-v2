import { FastifyInstance } from "fastify";
import { LearningCategoriesRequest } from "../../../types/learning";
import { learningDataRequest } from "../courses/route";
import { invalidateCatalogue } from "../utils/learning-session-cache";

export async function learningCategoriesRoute(fastify: FastifyInstance) {
    /**
     * One level of the Junia Learning catalogue. No `categoryId` → the root
     * categories (JUNIA, CPGE - Ozanam, ...); with it → that category's
     * sub-categories and courses.
     */
    fastify.post<{ Body: LearningCategoriesRequest }>(
        "/learning/categories",
        {
            schema: {
                body: {
                    type: "object",
                    properties: {
                        email: { type: "string" },
                        password: { type: "string" },
                        categoryId: { type: "number" },
                        refresh: { type: "boolean" },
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
                                    id: { type: ["number", "null"] },
                                    categories: {
                                        type: "array",
                                        items: {
                                            type: "object",
                                            properties: {
                                                id: { type: "number" },
                                                name: { type: "string" },
                                                inCatalogue: {
                                                    type: "boolean",
                                                },
                                            },
                                        },
                                    },
                                    courses: {
                                        type: "array",
                                        items: {
                                            type: "object",
                                            properties: {
                                                id: { type: "number" },
                                                name: { type: "string" },
                                                shortname: { type: "string" },
                                                url: { type: "string" },
                                                inCatalogue: {
                                                    type: "boolean",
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
        async (request) => {
            if (request.body.refresh) {
                invalidateCatalogue(request.body.email);
            }
            return learningDataRequest(request.body.email, (learning) =>
                learning.getCategory(request.body.categoryId)
            );
        }
    );
}
