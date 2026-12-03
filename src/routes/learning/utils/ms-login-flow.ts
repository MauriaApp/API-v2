/**
 * Microsoft (ests) login flow driving Junia Learning's Moodle `auth_oidc`
 * SSO — the interactive counterpart of Aurion's one-shot login.
 *
 * Shape of the flow (verified against live ests pages): Moodle /auth/oidc/
 * redirects to login.microsoftonline.com's authorize endpoint; the
 * credentials post goes to the page's `urlPost`; the response either asks for
 * the second factor (SAS BeginAuth/EndAuth, whose `Entropy` is the number
 * Authenticator asks for), asks to keep the session (KMSI, declined), or
 * hands the authorization code back to Moodle through a `form_post`.
 *
 * This mirrors the state machine documented by the open-source
 * `utn-mcp` sso-login.ts implementation (MIT) — the same SAS endpoints
 * Microsoft's own page calls, only driven headlessly.
 */

import got from "got";
import type { Got } from "got";
import { CookieJar } from "tough-cookie";
import {
    cfgArray,
    cfgString,
    decodeHtmlEntities,
    parseEstsConfig,
    parseFormPost,
    stripTags,
    type EstsConfig,
} from "./ests-parser";
import {
    JUNIA_LEARNING_BASE_URL,
    parseMoodleState,
    type MoodleState,
} from "./learning-session-cache";

export class LearningLoginError extends Error {
    constructor(
        message: string,
        /** `credentials`: wrong email/password. `cancelled`: A2F denied. */
        public readonly reason: "credentials" | "cancelled" | "flow" = "flow"
    ) {
        super(message);
        this.name = "LearningLoginError";
    }
}

type MfaKind = "approve" | "code";

interface Proof {
    id: string;
    kind: MfaKind;
    name: string;
    isDefault: boolean;
}

/**
 * The `authMethodId`s the flow can complete: the approval ones (push, call)
 * work headlessly, the code ones would need the user to type the code our UI
 * does not ask for yet.
 */
const MFA_METHODS: Record<string, { kind: MfaKind; label: string }> = {
    PhoneAppNotification: {
        kind: "approve",
        label: "Notification Microsoft Authenticator",
    },
    CompanionAppsNotification: {
        kind: "approve",
        label: "Notification Microsoft Authenticator",
    },
    PhoneAppOTP: { kind: "code", label: "Code Microsoft Authenticator" },
    OneWaySMS: { kind: "code", label: "Code par SMS" },
    TwoWayVoiceMobile: { kind: "approve", label: "Appel sur mobile" },
    TwoWayVoiceAlternateMobile: {
        kind: "approve",
        label: "Appel sur mobile alternatif",
    },
    TwoWayVoiceOffice: { kind: "approve", label: "Appel au téléphone du bureau" },
};

const MS_ORIGIN = "https://login.microsoftonline.com";
const MAX_REDIRECTS = 10;
/** Microsoft's own login walks at most a handful of pages after the password. */
const MAX_STEPS = 8;

interface Page {
    url: string;
    body: string;
}

/** SasResponse of SAS/BeginAuth and SAS/EndAuth. */
interface SasResponse {
    Success?: boolean;
    ResultValue?: string;
    Message?: string;
    SessionId?: string;
    FlowToken?: string;
    Ctx?: string;
    /** The number Authenticator asks the user to type; 0 when not asked. */
    Entropy?: number;
}

function absoluteMsUrl(url: string): string {
    if (url.startsWith("http")) {
        return url;
    }
    return `${MS_ORIGIN}${url.startsWith("/") ? "" : "/"}${url}`;
}

export class MicrosoftLoginFlow {
    /** One jar for the whole trip: ests cookies, then Moodle's session. */
    readonly cookieJar = new CookieJar();

    private client: Got;

    // ests session state, carried between begin(), poll() and complete().
    private email = "";
    private canary = "";
    private chosenProof: Proof | null = null;
    private urlPost = "";
    private sasCtx = "";
    private sasFlowToken = "";
    private sasSessionId = "";
    private pollCount = 0;
    /** Config of the page that asked for the A2F (holds `urlEndAuth`). */
    private mfaConfig: EstsConfig = {};

    constructor() {
        this.client = got.extend({
            cookieJar: this.cookieJar,
            throwHttpErrors: false,
            followRedirect: false,
            timeout: { request: 30_000 },
            headers: {
                "User-Agent":
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:135.0) Gecko/20100101 Firefox/135.0",
                "Accept-Language": "fr-FR,fr;q=0.9,en;q=0.8",
            },
        });
    }

    /** Follow a redirect chain (redirects always land on a GET). */
    private async follow(url: string): Promise<Page> {
        let current = url;
        for (let i = 0; i < MAX_REDIRECTS; i++) {
            const response = await this.client.get(current, {
                responseType: "text",
            });
            if (
                response.statusCode >= 300 &&
                response.statusCode < 400 &&
                typeof response.headers.location === "string"
            ) {
                current = new URL(
                    response.headers.location,
                    current
                ).toString();
                continue;
            }
            return { url: current, body: String(response.body) };
        }
        throw new LearningLoginError(
            "Trop de redirections pendant la connexion Microsoft"
        );
    }

    /** POST a form, then follow its redirect chain. */
    private async postForm(
        url: string,
        form: Record<string, string>
    ): Promise<Page> {
        const response = await this.client.post(url, {
            form,
            headers: { Referer: url },
        });
        if (
            response.statusCode >= 300 &&
            response.statusCode < 400 &&
            typeof response.headers.location === "string"
        ) {
            return this.follow(
                new URL(response.headers.location, url).toString()
            );
        }
        return { url, body: String(response.body) };
    }

    /**
     * Drive the login up to the A2F prompt. Returns the number-matching code
     * to show the user (Authenticator's "Entropy"), or `moodleState` when the
     * account had no A2F and the login completed on its own.
     */
    async begin(
        email: string,
        password: string
    ): Promise<{ mfaCode: string | null; moodleState: MoodleState | null }> {
        this.email = email;
        // Moodle's auth_oidc redirect hands over the ests authorize URL.
        const entry = await this.client.get(
            `${JUNIA_LEARNING_BASE_URL}/auth/oidc/?source=loginpage`,
            { responseType: "text" }
        );
        const authorizeUrl =
            typeof entry.headers.location === "string"
                ? entry.headers.location
                : null;
        if (entry.statusCode !== 303 || !authorizeUrl) {
            throw new LearningLoginError(
                "Redirection Junia Learning → Microsoft introuvable"
            );
        }
        const loginPage = await this.follow(authorizeUrl);
        const config = parseEstsConfig(loginPage.body);
        const urlPost = absoluteMsUrl(cfgString(config, "urlPost"));
        const flowToken = cfgString(config, "sFT");
        if (!urlPost || !flowToken) {
            throw new LearningLoginError(
                "Formulaire de login Microsoft introuvable"
            );
        }
        console.log("[learning-login] parsed the ests login page");

        // The credentials post — the exact form Microsoft's own page posts.
        const page = await this.postForm(urlPost, {
            login: email,
            loginfmt: email,
            passwd: password,
            type: "11",
            LoginOptions: "3",
            flowToken,
            ctx: cfgString(config, "sCtx"),
            canary: cfgString(config, "canary"),
            i13: "0",
            ps: "2",
        });
        console.log("[learning-login] credentials posted");

        const outcome = await this.advance(page);
        if ("moodleState" in outcome) {
            return { mfaCode: null, moodleState: outcome.moodleState };
        }
        return { mfaCode: outcome.mfaCode, moodleState: null };
    }

    /**
     * Walk the Microsoft pages after a post until either the A2F is asked
     * (returns the code to display, the SAS exchange being started) or the
     * OIDC round trip completes and Moodle hands back its session.
     */
    private async advance(
        page: Page
    ): Promise<{ mfaCode: string | null } | { moodleState: MoodleState }> {
        for (let step = 0; step < MAX_STEPS; step++) {
            // The last hop is a bare `form_post` page (no $Config at all):
            // check forms before parsing anything.
            const form = parseFormPost(page.body);
            if (
                form &&
                (/junia-learning\.com/.test(form.action) ||
                    form.action.startsWith("/"))
            ) {
                console.log(
                    "[learning-login] submitting the authorization code to Moodle"
                );
                await this.postForm(
                    form.action.startsWith("http")
                        ? form.action
                        : `${JUNIA_LEARNING_BASE_URL}${form.action}`,
                    form.fields
                );
                const moodleState = parseMoodleState(
                    await this.fetchDashboard()
                );
                console.log("[learning-login] Moodle session established");
                return { moodleState };
            }

            let config: EstsConfig | null = null;
            try {
                config = parseEstsConfig(page.body);
            } catch {
                config = null;
            }
            if (!config) {
                if (form) {
                    page = await this.postForm(
                        form.action.startsWith("http")
                            ? form.action
                            : `${MS_ORIGIN}${form.action.startsWith("/") ? "" : "/"}${form.action}`,
                        form.fields
                    );
                    continue;
                }
                throw new LearningLoginError(
                    `Page de login Microsoft inattendue (${new URL(page.url).pathname})`
                );
            }

            const proofs = parseProofs(config);
            if (proofs.length > 0) {
                return this.startMfa(config, proofs);
            }

            const errorCode = cfgString(config, "sErrorCode");
            if (errorCode) {
                const message =
                    decodeHtmlEntities(
                        cfgString(config, "strServiceExceptionMessage")
                    ) || `AADSTS${errorCode}`;
                throw new LearningLoginError(
                    message,
                    /AADSTS50126|AADSTS50034|AADSTS50053|AADSTS50055|AADSTS50056/.test(
                        message
                    )
                        ? "credentials"
                        : "flow"
                );
            }

            // "Stay signed in?" — declined, the API caches the session itself.
            const nextUrlPost = absoluteMsUrl(cfgString(config, "urlPost"));
            if (nextUrlPost) {
                page = await this.postForm(nextUrlPost, {
                    LoginOptions: "1",
                    type: "28",
                    ctx: cfgString(config, "sCtx"),
                    flowToken: cfgString(config, "sFT"),
                    canary: cfgString(config, "canary"),
                });
                continue;
            }

            if (form) {
                page = await this.postForm(
                    form.action.startsWith("http")
                        ? form.action
                        : `${MS_ORIGIN}${form.action.startsWith("/") ? "" : "/"}${form.action}`,
                    form.fields
                );
                continue;
            }

            throw new LearningLoginError(
                `Page de login Microsoft inattendue (${new URL(page.url).pathname})`
            );
        }
        throw new LearningLoginError("Trop d'étapes dans le login Microsoft");
    }

    /** Push/notification A2F: starts it and returns the number to display. */
    private async startMfa(
        config: EstsConfig,
        proofs: Proof[]
    ): Promise<{ mfaCode: string | null }> {
        const urlBeginAuth = absoluteMsUrl(cfgString(config, "urlBeginAuth"));
        if (!urlBeginAuth) {
            throw new LearningLoginError("Endpoint A2F Microsoft introuvable");
        }
        const preferred =
            proofs.find((proof) => proof.isDefault)?.id ?? null;
        const approve = proofs
            .filter((proof) => proof.kind === "approve")
            .sort((a, b) =>
                Number(b.id === preferred) - Number(a.id === preferred)
            );
        const chosen = approve[0];
        if (!chosen) {
            throw new LearningLoginError(
                `Ce compte n'utilise que des méthodes A2F par code (${proofs
                    .map((proof) => proof.name)
                    .join(", ")}), pas encore gérées par Mauria`
            );
        }
        this.chosenProof = chosen;
        this.canary = cfgString(config, "canary");
        this.urlPost = absoluteMsUrl(cfgString(config, "urlPost"));
        this.sasCtx = cfgString(config, "sCtx");
        this.sasFlowToken = cfgString(config, "sFT");
        this.mfaConfig = config;

        const begin = await this.postSas(urlBeginAuth, {
            AuthMethodId: chosen.id,
            Method: "BeginAuth",
            ctx: this.sasCtx,
            flowToken: this.sasFlowToken,
        });
        if (begin.Success !== true) {
            throw new LearningLoginError(
                `Microsoft n'a pas pu démarrer l'A2F (${begin.Message || begin.ResultValue || "réponse vide"})`
            );
        }
        this.sasSessionId = begin.SessionId ?? "";
        this.sasCtx = begin.Ctx ?? this.sasCtx;
        this.sasFlowToken = begin.FlowToken ?? this.sasFlowToken;
        this.pollCount = 0;
        const entropy = begin.Entropy ? String(begin.Entropy) : null;
        // Nothing from the MFA config reaches the logs: it is the object that
        // carries the code, so even the method name counts as sensitive. The
        // code is returned to the app and shown there, and nowhere else.
        console.log("[learning-login] A2F started");
        return { mfaCode: entropy };
    }

    /** One EndAuth poll: pending until the user approves, then approved. */
    async poll(): Promise<"pending" | "approved"> {
        const urlEndAuth = absoluteMsUrl(
            cfgString(this.mfaConfig, "urlEndAuth")
        );
        if (!urlEndAuth) {
            throw new LearningLoginError("Endpoint A2F Microsoft introuvable");
        }
        this.pollCount += 1;
        const end = await this.postSas(urlEndAuth, {
            Method: "EndAuth",
            AuthMethodId: this.chosenProof?.id ?? "",
            SessionId: this.sasSessionId,
            FlowToken: this.sasFlowToken,
            Ctx: this.sasCtx,
            PollCount: this.pollCount,
        });
        this.sasCtx = end.Ctx ?? this.sasCtx;
        this.sasFlowToken = end.FlowToken ?? this.sasFlowToken;
        if (end.Success === true) {
            console.log("[learning-login] A2F approved");
            return "approved";
        }
        if (end.ResultValue === "AuthenticationPending") {
            return "pending";
        }
        throw new LearningLoginError(
            end.Message ||
                end.ResultValue ||
                "A2F Microsoft échouée",
            /cancel|expired|timeout/i.test(
                `${end.ResultValue ?? ""} ${end.Message ?? ""}`
            )
                ? "cancelled"
                : "flow"
        );
    }

    /**
     * Finish the login after the approval: the MFA continuation post resumes
     * the flow (KMSI, then the OIDC form_post back to Moodle), and the
     * dashboard gives us sesskey and user id.
     */
    async complete(): Promise<MoodleState> {
        if (!this.chosenProof || !this.urlPost) {
            throw new LearningLoginError("A2F non approuvée");
        }
        const page = await this.postForm(this.urlPost, {
            request: this.sasCtx,
            mfaAuthMethod: this.chosenProof.id,
            flowToken: this.sasFlowToken,
            canary: this.canary,
            otc: "",
            login: this.email,
            hideSmsInMfaProofs: "false",
        });
        const outcome = await this.advanceAfterMfa(page);
        return outcome;
    }

    private async advanceAfterMfa(page: Page): Promise<MoodleState> {
        const outcome = await this.advance(page);
        if ("moodleState" in outcome) {
            return outcome.moodleState;
        }
        throw new LearningLoginError(
            "Microsoft demande à nouveau l'A2F après validation"
        );
    }

    /**
     * The SAS endpoints live on the A2F page; `urlEndAuth` is read from the
     * config captured at startMfa() time (see `mfaConfig`).
     */
    private async postSas(
        url: string,
        body: Record<string, unknown>
    ): Promise<SasResponse> {
        const response = await this.client.post(url, {
            headers: {
                canary: this.canary,
                Accept: "application/json",
                "Content-Type": "application/json",
                Referer: this.urlPost,
            },
            json: body,
        });
        let parsed: SasResponse = {};
        try {
            parsed = JSON.parse(String(response.body)) as SasResponse;
        } catch {
            throw new LearningLoginError(
                `Réponse A2F illisible (code HTTP ${response.statusCode})`
            );
        }
        return parsed;
    }

    /** The Moodle dashboard — sesskey and user id live in its config. */
    async fetchDashboard(): Promise<string> {
        const dashboard = await this.follow(`${JUNIA_LEARNING_BASE_URL}/my/`);
        return dashboard.body;
    }
}

/** The account's A2F methods, filtered to the ones the flow can drive. */
function parseProofs(config: EstsConfig): Proof[] {
    return cfgArray(config, "arrUserProofs")
        .map((entry): Proof | null => {
            const proof =
                entry && typeof entry === "object"
                    ? (entry as Record<string, unknown>)
                    : null;
            const id =
                proof && typeof proof.authMethodId === "string"
                    ? proof.authMethodId
                    : "";
            if (!id) {
                return null;
            }
            const known = MFA_METHODS[id];
            return {
                id,
                kind: known?.kind ?? "code",
                name: known?.label ?? stripTags(String(proof?.display ?? id)),
                isDefault: proof?.isDefault === true,
            };
        })
        .filter((proof): proof is Proof => proof !== null);
}
