// Loads .env / .env.dev before anything else: every module below reads
// process.env at import time, so this must stay the first import.
import { isDev } from "./utils/env";
import Fastify from "fastify";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import aurionRoutes from "./routes/aurion/index";
import supaDataRoutes from "./routes/supa-data/index";
import lacathoRoutes from "./routes/lacatho/index";
import findmyroomRoutes from "./routes/findmyroom/index";
import crousRoutes from "./routes/crous/index";
import printRoutes from "./routes/print/index";
import badjuniaRoutes from "./routes/badjunia/index";
import palantirRoutes from "./routes/palantir/index";
import { loadPersistedIndex } from "./routes/palantir/utils/palantir-index";
import learningRoutes from "./routes/learning/index";
import devRoutes from "./routes/dev/index";

import Sentry from "@sentry/node";
import "./utils/sentry";

import fastifyCors from "@fastify/cors";

const port = process.env.PORT || 8080;
const host = process.env.HOST || "0.0.0.0";

// The calendar subscription blobs (base64url of an encrypted payload) run
// well past find-my-way's default 100-char param limit — without this the
// GET /aurion/calendar/:blob route silently 404s on real URLs.
const app = Fastify({
    logger: false,
    routerOptions: { maxParamLength: 500 },
});

Sentry.setupFastifyErrorHandler(app as any);

const start = async () => {
    try {
        // Register CORS plugin
        await app.register(fastifyCors, {
            origin: true,
            credentials: true,
            // Otherwise `fetch` hides the Moodle filename from the Webapp and
            // downloads end up with the fallback name.
            exposedHeaders: ["content-disposition"],
        });

        // Enregistrer Swagger en premier
        await app.register(swagger, {
            openapi: {
                info: {
                    title: "API Mauria",
                    description:
                        "API propre avec Fastify, TypeScript et Swagger. Toutes les routes sont documentées ici, avec exemples de requêtes et réponses.",
                    version: "2.0.0",
                },
            },
        });

        // Routes Aurion
        await Promise.all(
            Object.values(aurionRoutes).map((route) => app.register(route))
        );
        // Routes SupaData
        await Promise.all(
            Object.values(supaDataRoutes).map((route) => app.register(route))
        );
        // Routes La Catho (menu du jour des RU de Lille)
        await Promise.all(
            Object.values(lacathoRoutes).map((route) => app.register(route))
        );
        // Routes Crous (menu du CastelRU, Châteauroux)
        await Promise.all(
            Object.values(crousRoutes).map((route) => app.register(route))
        );
        // Routes FindMyRoom (disponibilité des salles Junia)
        await Promise.all(
            Object.values(findmyroomRoutes).map((route) =>
                app.register(route)
            )
        );
        // Routes Print (gestion des impressions Junia, YSoft SafeQ)
        await Promise.all(
            Object.values(printRoutes).map((route) => app.register(route))
        );
        // Routes BadJunia (statut d'Aurion et du Wi-Fi Junia)
        await Promise.all(
            Object.values(badjuniaRoutes).map((route) => app.register(route))
        );
        // Routes Palantir (recherche de plannings salle / enseignant / groupe)
        await Promise.all(
            Object.values(palantirRoutes).map((route) => app.register(route))
        );
        // Routes Junia Learning (Moodle derrière le SSO Microsoft, A2F incluse)
        await Promise.all(
            Object.values(learningRoutes).map((route) => app.register(route))
        );
        // Dev-only tooling routes (never registered in production builds)
        if (isDev) {
            await Promise.all(
                Object.values(devRoutes).map((route) => app.register(route))
            );
        }

        await app.register(swaggerUi, {
            routePrefix: "/",
            uiConfig: {
                docExpansion: "list",
                deepLinking: false,
            },
        });

        // Palantir: load the persisted index (if any) before serving, so the
        // first request after a deploy already answers search results. A
        // missing index is not a boot failure — it just serves empty results
        // until the weekly harvester publishes a fresh one — and a hanging
        // Supabase must not wedge the boot either.
        await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
                console.warn(
                    "[palantir] index load timed out, serving without it"
                );
                resolve();
            }, 15000);
            loadPersistedIndex()
                .catch(() => false)
                .then(() => {
                    clearTimeout(timer);
                    resolve();
                });
        });

        await app.listen({ port: Number(port), host });
        if (isDev) {
            console.log(`Server listening at + Swagger http://${host}:${port}`);
        }
    } catch (err) {
        Sentry.captureException(err);
        app.log.error(err);
        process.exit(1);
    }
};

start();
