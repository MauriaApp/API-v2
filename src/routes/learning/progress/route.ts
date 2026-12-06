import { FastifyInstance } from "fastify";
import { getLearningProgress } from "../utils/learning-progress";
import { credentialKey } from "../../../utils/credential-key";

export async function learningProgressRoute(fastify: FastifyInstance) {
    /**
     * How far the scrape currently running for this student has come
     * (enrolment catalogue, course sections). The Webapp polls this while
     * its own request is in flight; `data` is null when nothing is running
     * or the flow just finished.
     *
     * A POST rather than a GET with the email in the query: the progress is
     * keyed on the credentials, so a bare email would answer "nothing
     * running" to anyone — the old shape leaked whether a student was
     * scraping, and passwords have no business in a URL.
     */
    fastify.post<{ Body: { email: string; password: string } }>(
        "/learning/progress",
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
                data: getLearningProgress(
                    credentialKey(
                        request.body.email,
                        request.body.password
                    )
                ),
            };
        }
    );
}
