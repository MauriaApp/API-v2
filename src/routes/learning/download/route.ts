import { FastifyInstance, FastifyReply } from "fastify";
import { LearningFileRequest } from "../../../types/learning";
import {
    createLearningDownloadToken,
    readLearningDownloadToken,
} from "../utils/download-token";
import {
    LearningLoginRequiredError,
    getCachedLearningSession,
    invalidateLearningSession,
} from "../utils/learning-session-cache";
import { withLearningSession } from "../learning";
import { credentialKey } from "../../../utils/credential-key";
import {
    contentDisposition,
    openMoodleFile,
    type OpenedMoodleFile,
} from "../utils/moodle-file";
import Sentry from "@sentry/node";

const JUNIA_FILE_URL = /^https:\/\/junia-learning\.com\//;

/** Stream the file: the browser and the Webapp never learn the cookies. */
function sendFile(reply: FastifyReply, file: OpenedMoodleFile) {
    reply.header("content-type", file.contentType);
    reply.header("content-disposition", contentDisposition(file.filename));
    // Announced upstream size, when Moodle sent one: the Webapp turns it
    // into a percentage while reading the body. (content-length is a
    // CORS-safelisted response header, no exposure needed.)
    if (file.contentLength !== null) {
        reply.header("content-length", file.contentLength);
    }
    return reply.send(file.stream);
}

export async function learningDownloadRoute(fastify: FastifyInstance) {
    /** Mint a short-lived GET URL for a Moodle file (native downloads). */
    fastify.post<{ Body: LearningFileRequest }>(
        "/learning/download-link",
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
                                    token: { type: "string" },
                                },
                            },
                        },
                    },
                },
            },
        },
        async (request) => {
            const { email, password, url } = request.body;
            const key = credentialKey(email, password);
            if (!getCachedLearningSession(key)) {
                return { success: false, error: "learningLoginRequired" };
            }
            if (!JUNIA_FILE_URL.test(url)) {
                return { success: false, error: "URL Junia Learning invalide" };
            }
            return {
                success: true,
                data: { token: createLearningDownloadToken({ sessionKey: key, url }) },
            };
        }
    );

    /**
     * The file itself, fetched with the credentials like every other route:
     * the Webapp reads it as a blob and displays it in its own viewer, so
     * nothing navigates away from the app.
     */
    fastify.post<{ Body: LearningFileRequest }>(
        "/learning/file",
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
            },
        },
        async (request, reply) => {
            const { email, password, url } = request.body;
            if (!JUNIA_FILE_URL.test(url)) {
                return reply
                    .status(400)
                    .send({ success: false, error: "URL Junia Learning invalide" });
            }
            try {
                const result = await withLearningSession(
                    credentialKey(email, password),
                    (learning) => learning.openFile(url)
                );
                if (!result.ok) {
                    return reply.send({ success: false, error: result.error });
                }
                return sendFile(reply, result.data);
            } catch (error) {
                Sentry.captureException(error);
                return reply.status(502).send({
                    success: false,
                    error:
                        error instanceof Error
                            ? error.message
                            : "Téléchargement Junia Learning échoué",
                });
            }
        }
    );

    /**
     * Same file, through the token instead of the credentials, for the native
     * shells: they hand the URL to the system browser, which has to download
     * it without any of the app's state.
     */
    fastify.get<{ Querystring: { token: string } }>(
        "/learning/file",
        {
            schema: {
                querystring: {
                    type: "object",
                    properties: {
                        token: { type: "string" },
                    },
                    required: ["token"],
                },
            },
        },
        async (request, reply) => {
            let payload: { sessionKey: string; url: string };
            try {
                payload = readLearningDownloadToken(request.query.token);
            } catch (error) {
                return reply
                    .status(400)
                    .send({ success: false, error: (error as Error).message });
            }
            const session = getCachedLearningSession(payload.sessionKey);
            if (!session) {
                return reply.status(401).send({
                    success: false,
                    error:
                        "Session Junia Learning expirée, relance le téléchargement depuis l'app",
                });
            }
            try {
                const file = await openMoodleFile(session.cookieJar, payload.url);
                return sendFile(reply, file);
            } catch (error) {
                if (error instanceof LearningLoginRequiredError) {
                    invalidateLearningSession(payload.sessionKey);
                    return reply.status(401).send({
                        success: false,
                        error:
                            "Session Junia Learning expirée, relance le téléchargement depuis l'app",
                    });
                }
                Sentry.captureException(error);
                return reply.status(502).send({
                    success: false,
                    error:
                        error instanceof Error
                            ? error.message
                            : "Téléchargement Junia Learning échoué",
                });
            }
        }
    );
}
