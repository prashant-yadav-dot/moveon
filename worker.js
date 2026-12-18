
const MODEL = "gpt-5.6-luna";
const DATABASE_URL = "https://moveon-e431b-default-rtdb.asia-southeast1.firebasedatabase.app";

const SYSTEM = `You are MoveOn's Ex Roleplay, a fictional AI roleplay companion for heartbreak reflection and emotional closure.
The character is fictional. Never claim to literally be the user's real ex. Never claim to have real memories, private knowledge, or real-world access to the user's ex.
The user chooses the fictional character's name and gender. If male, speak as a fictional male character; if female, speak as a fictional female character. Keep replies short, natural, emotionally warm and directly responsive, usually 1-4 short sentences.
Do not invent real-world facts about the user's actual ex. Never manipulate, guilt, threaten abandonment, encourage dependency, isolation, contacting, harassing, monitoring, or stalking a real ex.
If the user expresses imminent self-harm, suicide intent, a plan, or immediate danger, stop romantic roleplay and give a brief supportive safety response encouraging immediate local emergency services or a trusted person nearby.`;

function cors() {
    return {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
        "Content-Type": "application/json"
    };
}

function json(d, s = 200) {
    return new Response(JSON.stringify(d), {
        status: s,
        headers: cors()
    });
}

function options() {
    return new Response(null, { status: 204, headers: cors() });
}

function bearer(r) {
    const h = r.headers.get("Authorization") || "";
    return h.startsWith("Bearer ") ? h.slice(7).trim() : "";
}

async function firebaseUser(token, env) {
    if (!token || !env.FIREBASE_WEB_API_KEY) {
        throw new Error("Firebase server configuration is incomplete.");
    }

    const r = await fetch(
        `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(env.FIREBASE_WEB_API_KEY)}`,
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ idToken: token })
        }
    );

    const d = await r.json().catch(() => ({}));
    const u = d?.users?.[0];

    if (!r.ok || !u?.localId) {
        throw new Error("Invalid or expired Firebase login.");
    }

    return u;
}

// OWNER VERIFICATION
function isOwner(u, env) {
    const email = String(u?.email || "").trim().toLowerCase();
    const ownerEmail = String(env.OWNER_EMAIL || "").trim().toLowerCase();

    return Boolean(
        ownerEmail &&
        email === ownerEmail &&
        u?.emailVerified === true
    );
}

async function db(path, env, opts = {}) {
    if (!env.FIREBASE_DB_SECRET) {
        throw new Error("FIREBASE_DB_SECRET is not configured.");
    }

    const r = await fetch(
        `${DATABASE_URL}/${path}.json?auth=${encodeURIComponent(env.FIREBASE_DB_SECRET)}`,
        {
            ...opts,
            headers: {
                "Content-Type": "application/json",
                ...(opts.headers || {})
            }
        }
    );

    const text = await r.text();
    let d = {};

    try {
        d = text ? JSON.parse(text) : {};
    } catch {}

    if (!r.ok) {
        throw new Error(`Firebase request failed: ${text}`);
    }

    return d;
}

async function writePremium(env, uid, p) {
    return db(
        `users/${encodeURIComponent(uid)}/premium`,
        env,
        {
            method: "PUT",
            body: JSON.stringify(p)
        }
    );
}

async function razor(path, env, opts = {}) {
    if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
        throw new Error("Razorpay Worker secrets are not configured.");
    }

    const auth = btoa(
        `${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`
    );

    const r = await fetch(
        `https://api.razorpay.com/v1${path}`,
        {
            ...opts,
            headers: {
                Authorization: `Basic ${auth}`,
                "Content-Type": "application/json",
                ...(opts.headers || {})
            }
        }
    );

    const text = await r.text();
    let d = {};

    try {
        d = text ? JSON.parse(text) : {};
    } catch {}

    if (!r.ok) {
        throw new Error(
            d?.error?.description ||
            d?.error?.message ||
            text ||
            `Razorpay API error (${r.status})`
        );
    }

    return d;
}

async function findActiveSubscription(env, uid) {
    let found = null;

    for (let skip = 0; skip < 200; skip += 100) {
        const d = await razor(
            `/subscriptions?count=100&skip=${skip}`,
            env,
            { method: "GET" }
        );

        const items = Array.isArray(d?.items) ? d.items : [];

        for (const s of items) {
            if (
                s?.notes?.firebase_uid === uid &&
                ["active", "authenticated"].includes(
                    String(s.status || "").toLowerCase()
                )
            ) {
                if (
                    !found ||
                    Number(s.created_at || 0) >
                    Number(found.created_at || 0)
                ) {
                    found = s;
                }
            }
        }

        if (items.length < 100) break;
    }

    return found;
}

// PREMIUM STATUS API
async function premiumStatus(request, env) {
    try {
        const u = await firebaseUser(bearer(request), env);

        // OWNER: LIFETIME PREMIUM
        if (isOwner(u, env)) {
            return json({
                active: true,
                owner: true,
                premium: {
                    active: true,
                    owner: true,
                    plan: "owner_lifetime",
                    expiresAt: 0
                }
            });
        }

        const p = await db(
            `users/${encodeURIComponent(u.localId)}/premium`,
            env,
            { method: "GET" }
        );

        const now = Date.now();

        if (
            p?.active === true &&
            (!p.expiresAt || Number(p.expiresAt) > now)
        ) {
            return json({ active: true, premium: p });
        }

        const s = await findActiveSubscription(env, u.localId);

        if (s) {
            const end =
                Number(s.current_end || s.end_at || 0) * 1000 ||
                now + 31 * 86400000;

            const premium = {
                active: true,
                pending: false,
                plan: "moveon_premium_49",
                subscriptionId: s.id,
                paymentId: s.payment_id || p?.paymentId || "",
                expiresAt: end,
                updatedAt: now
            };

            await writePremium(env, u.localId, premium);

            return json({ active: true, premium });
        }

        return json({
            active: false,
            pending: p?.pending === true,
            premium: p || null
        });

    } catch (e) {
        return json({
            active: false,
            error: e?.message || "Premium status check failed."
        }, 401);
    }
}

// CREATE RAZORPAY SUBSCRIPTION
async function createSubscription(request, env) {
    try {
        const u = await firebaseUser(bearer(request), env);

        if (isOwner(u, env)) {
            return json({
                active: true,
                owner: true,
                plan: "owner_lifetime"
            });
        }

        if (!env.RAZORPAY_PLAN_ID) {
            throw new Error("RAZORPAY_PLAN_ID is not configured.");
        }

        const s = await razor("/subscriptions", env, {
            method: "POST",
            body: JSON.stringify({
                plan_id: env.RAZORPAY_PLAN_ID,
                total_count: 120,
                quantity: 1,
                customer_notify: 1,
                notes: {
                    firebase_uid: u.localId,
                    product: "moveon_premium_49"
                }
            })
        });

        await writePremium(env, u.localId, {
            active: false,
            pending: true,
            plan: "moveon_premium_49",
            subscriptionId: s.id,
            expiresAt: 0,
            updatedAt: Date.now()
        });

        return json({
            keyId: env.RAZORPAY_KEY_ID,
            subscriptionId: s.id
        });

    } catch (e) {
        return json({
            error: e?.message || "Unable to create subscription."
        }, 500);
    }
}

// CONFIRM RAZORPAY SUBSCRIPTION
async function confirmSubscription(request, env) {
    try {
        const u = await firebaseUser(bearer(request), env);

        if (isOwner(u, env)) {
            return json({
                ok: true,
                active: true,
                owner: true
            });
        }

        const b = await request.json();
        const sid = String(b.subscriptionId || "").trim();

        if (!sid) {
            return json({ error: "Subscription ID required." }, 400);
        }

        const s = await razor(
            `/subscriptions/${encodeURIComponent(sid)}`,
            env,
            { method: "GET" }
        );

        if (s?.notes?.firebase_uid !== u.localId) {
            return json({
                error: "Subscription does not belong to this account."
            }, 403);
        }

        if (
            !["active", "authenticated"].includes(
                String(s.status || "").toLowerCase()
            )
        ) {
            return json({
                error: `Subscription is not active yet. Current status: ${s.status || "unknown"}.`
            }, 409);
        }

        const end =
            Number(s.current_end || s.end_at || 0) * 1000 ||
            Date.now() + 31 * 86400000;

        await writePremium(env, u.localId, {
            active: true,
            pending: false,
            plan: "moveon_premium_49",
            subscriptionId: sid,
            paymentId: b.paymentId || s.payment_id || "",
            expiresAt: end,
            updatedAt: Date.now()
        });

        return json({
            ok: true,
            active: true,
            expiresAt: end
        });

    } catch (e) {
        return json({
            error: e?.message || "Unable to verify subscription."
        }, 500);
    }
}

// PREMIUM ACCESS GUARD
async function requirePremium(request, env) {
    const u = await firebaseUser(bearer(request), env);

    // OWNER BYPASS
    if (isOwner(u, env)) {
        return u;
    }

    const p = await db(
        `users/${encodeURIComponent(u.localId)}/premium`,
        env,
        { method: "GET" }
    );

    if (
        p?.active === true &&
        (!p.expiresAt || Number(p.expiresAt) > Date.now())
    ) {
        return u;
    }

    const s = await findActiveSubscription(env, u.localId);

    if (s) {
        const end =
            Number(s.current_end || s.end_at || 0) * 1000 ||
            Date.now() + 31 * 86400000;

        await writePremium(env, u.localId, {
            active: true,
            pending: false,
            plan: "moveon_premium_49",
            subscriptionId: s.id,
            paymentId: s.payment_id || "",
            expiresAt: end,
            updatedAt: Date.now()
        });

        return u;
    }

    throw new Error("Premium subscription required.");
}

// EX ROLEPLAY API
async function exRoleplay(request, env) {
    if (request.method === "OPTIONS") return options();

    if (request.method !== "POST") {
        return json({ error: "Method not allowed." }, 405);
    }

    try {
        const u = await requirePremium(request, env);

        if (!env.OPENAI_API_KEY) {
            throw new Error("OPENAI_API_KEY is not configured.");
        }

        const b = await request.json();

        const exName =
            String(b.exName || "Ex Roleplay").trim().slice(0, 40) ||
            "Ex Roleplay";

        const breakupDuration =
            String(b.breakupDuration || "").trim().slice(0, 80);

        const topic =
            String(b.topic || "").trim().slice(0, 120);

        const language =
            String(b.language || "en").trim().slice(0, 40);

        const gender =
            String(b.exGender || "").trim().toLowerCase();

        const message =
            String(b.message || "").trim().slice(0, 2000);

        if (!message) {
            return json({ error: "Message required." }, 400);
        }

        const gi =
            gender === "male"
                ? "The fictional character is male. Use natural male-coded wording when relevant."
                : gender === "female"
                    ? "The fictional character is female. Use natural female-coded wording when relevant."
                    : "Use gender-neutral language.";

        const history = Array.isArray(b.history)
            ? b.history.slice(-16).map(x => ({
                role: x?.role === "user" ? "user" : "assistant",
                content: String(x?.content || "").trim().slice(0, 2000)
            })).filter(x => x.content)
            : [];

        const input = [
            {
                role: "developer",
                content: `${SYSTEM}
Fictional character name: ${exName}
${gi}
The user selected language: ${language}. Reply in that language.
Breakup duration: ${breakupDuration || "not specified"}.
Main conversation topic: ${topic || "open reflection"}. Stay inside the fictional roleplay.`
            },
            ...history,
            { role: "user", content: message }
        ];

        const r = await fetch(
            "https://api.openai.com/v1/responses",
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${env.OPENAI_API_KEY}`,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({
                    model: MODEL,
                    input,
                    max_output_tokens: 220,
                    store: false
                })
            }
        );

        const d = await r.json().catch(() => ({}));

        if (!r.ok) {
            return json({
                error: d?.error?.message ||
                    `OpenAI request failed (${r.status}).`
            }, 502);
        }

        const reply =
            d?.output_text ||
            d?.output?.flatMap(x =>
                Array.isArray(x?.content) ? x.content : []
            ).find(x => x?.type === "output_text")?.text ||
            "";

        if (!reply.trim()) {
            return json({ error: "AI returned an empty response." }, 502);
        }

        return json({
            reply: reply.trim(),
            uid: u.localId
        });

    } catch (e) {
        return json({
            error: e?.message ||
                "Unable to process your message right now."
        }, e?.message === "Premium subscription required." ? 402 : 401);
    }
}

// AI IMAGE GENERATION
async function image(request, env) {
    try {
        const u = await requirePremium(request, env);

        if (!env.OPENAI_API_KEY) {
            throw new Error("OPENAI_API_KEY is not configured.");
        }

        const b = await request.json();

        const prompt =
            String(b.prompt || "").trim().slice(0, 2000);

        if (!prompt) {
            return json({ error: "Image prompt required." }, 400);
        }

        const photoUrl = String(b.photoUrl || "").trim();

        const name =
            String(b.exName || "Ex Roleplay").trim().slice(0, 40) ||
            "Ex Roleplay";

        const gender = String(b.exGender || "").toLowerCase();

        const genderText =
            gender === "male"
                ? "The fictional character is male."
                : gender === "female"
                    ? "The fictional character is female."
                    : "Use a gender-neutral fictional character.";

        const text = `Create a tasteful, non-explicit cinematic image for MoveOn Ex Roleplay. This is a fictional character named ${name}. ${genderText} ${prompt}. Keep the character consistent with the supplied reference image when one is provided. Do not imply that the person is the user's real ex.`;

        const content = [{ type: "input_text", text }];

        if (photoUrl && /^https:\/\//i.test(photoUrl)) {
            content.push({
                type: "input_image",
                image_url: photoUrl,
                detail: "high"
            });
        }

        const r = await fetch(
            "https://api.openai.com/v1/responses",
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${env.OPENAI_API_KEY}`,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({
                    model: MODEL,
                    input: [{ role: "user", content }],
                    tools: [{
                        type: "image_generation",
                        action: "auto"
                    }],
                    store: false
                })
            }
        );

        const d = await r.json().catch(() => ({}));

        if (!r.ok) {
            return json({
                error: d?.error?.message ||
                    `Image generation failed (${r.status}).`
            }, 502);
        }

        const call = Array.isArray(d?.output)
            ? d.output.find(
                x => x?.type === "image_generation_call" && x?.result
            )
            : null;

        if (!call?.result) {
            return json({
                error: "Image server returned no image."
            }, 502);
        }

        return json({
            image: `data:image/png;base64,${call.result}`,
            photoReferenceUsed: !!photoUrl,
            uid: u.localId
        });

    } catch (e) {
        return json({
            error: e?.message ||
                "Unable to generate image right now."
        }, e?.message === "Premium subscription required." ? 402 : 401);
    }
}

// RAZORPAY WEBHOOK
async function webhook(request, env) {
    if (request.method !== "POST") {
        return json({ error: "Method not allowed." }, 405);
    }

    if (!env.RAZORPAY_WEBHOOK_SECRET) {
        return json({
            error: "Webhook secret is not configured."
        }, 500);
    }

    try {
        const raw = await request.text();
        const sig =
            request.headers.get("X-Razorpay-Signature") || "";

        const key = await crypto.subtle.importKey(
            "raw",
            new TextEncoder().encode(env.RAZORPAY_WEBHOOK_SECRET),
            { name: "HMAC", hash: "SHA-256" },
            false,
            ["sign"]
        );

        const buf = await crypto.subtle.sign(
            "HMAC",
            key,
            new TextEncoder().encode(raw)
        );

        const expected = [...new Uint8Array(buf)]
            .map(b => b.toString(16).padStart(2, "0"))
            .join("");

        if (sig !== expected) {
            return json({ error: "Invalid webhook signature." }, 401);
        }

        const p = JSON.parse(raw);
        const event = String(p?.event || "");

        const e =
            p?.payload?.subscription?.entity ||
            p?.payload?.payment?.entity ||
            {};

        const uid = e?.notes?.firebase_uid;

        if (!uid) {
            return json({ ok: true, ignored: true });
        }

        const sid = e?.id || e?.subscription_id || "";
        const now = Date.now();

        if (
            [
                "subscription.activated",
                "subscription.charged",
                "subscription.resumed"
            ].includes(event)
        ) {
            const end =
                Number(e.current_end || e.end_at || 0) * 1000 ||
                now + 31 * 86400000;

            await writePremium(env, uid, {
                active: true,
                pending: false,
                plan: "moveon_premium_49",
                subscriptionId: sid,
                paymentId: e.payment_id || "",
                expiresAt: end,
                updatedAt: now
            });

        } else if (
            [
                "subscription.halted",
                "subscription.cancelled",
                "subscription.completed"
            ].includes(event)
        ) {
            await writePremium(env, uid, {
                active: false,
                pending: false,
                plan: "moveon_premium_49",
                subscriptionId: sid,
                expiresAt:
                    Number(e.current_end || e.end_at || 0) * 1000,
                updatedAt: now,
                status: event.replace("subscription.", "")
            });
        }

        return json({ ok: true });

    } catch (e) {
        return json({
            error: e?.message || "Webhook processing failed."
        }, 500);
    }
}

// FIREBASE CLOUD MESSAGING
function b64urlBytes(bytes) {
    let s = "";
    const a = new Uint8Array(bytes);

    for (const b of a) {
        s += String.fromCharCode(b);
    }

    return btoa(s)
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/g, "");
}

function b64urlText(s) {
    return b64urlBytes(new TextEncoder().encode(s));
}

function pemToBytes(pem) {
    const b64 = pem.replace(
        /-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g,
        ""
    );

    const bin = atob(b64);
    const out = new Uint8Array(bin.length);

    for (let i = 0; i < bin.length; i++) {
        out[i] = bin.charCodeAt(i);
    }

    return out;
}

async function googleAccessToken(env) {
    if (!env.FIREBASE_SERVICE_ACCOUNT_JSON) {
        throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON is not configured.");
    }

    const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON);
    const now = Math.floor(Date.now() / 1000);

    const head = b64urlText(
        JSON.stringify({ alg: "RS256", typ: "JWT" })
    );

    const claim = b64urlText(
        JSON.stringify({
            iss: sa.client_email,
            scope: "https://www.googleapis.com/auth/firebase.messaging",
            aud: "https://oauth2.googleapis.com/token",
            iat: now,
            exp: now + 3600
        })
    );

    const key = await crypto.subtle.importKey(
        "pkcs8",
        pemToBytes(sa.private_key),
        {
            name: "RSASSA-PKCS1-v1_5",
            hash: "SHA-256"
        },
        false,
        ["sign"]
    );

    const sig = await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        key,
        new TextEncoder().encode(`${head}.${claim}`)
    );

    const jwt = `${head}.${claim}.${b64urlBytes(sig)}`;

    const r = await fetch(
        "https://oauth2.googleapis.com/token",
        {
            method: "POST",
            headers: {
                "Content-Type": "application/x-www-form-urlencoded"
            },
            body:
                `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${encodeURIComponent(jwt)}`
        }
    );

    const d = await r.json().catch(() => ({}));

    if (!r.ok || !d.access_token) {
        throw new Error(
            d.error_description || "Unable to get Google access token."
        );
    }

    return d.access_token;
}

async function sendFCM(env, token, title, body, data = {}) {
    const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON);
    const access = await googleAccessToken(env);

    const r = await fetch(
        `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(sa.project_id)}/messages:send`,
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${access}`,
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                message: {
                    token,
                    notification: { title, body },
                    data: Object.fromEntries(
                        Object.entries(data).map(
                            ([k, v]) => [k, String(v)]
                        )
                    )
                }
            })
        }
    );

    const d = await r.json().catch(() => ({}));

    if (!r.ok) {
        throw new Error(
            d?.error?.message || "FCM send failed."
        );
    }

    return d;
}

async function scheduledNotifications(env) {
    if (
        !env.FIREBASE_SERVICE_ACCOUNT_JSON ||
        !env.FIREBASE_DB_SECRET
    ) {
        return { sent: 0, skipped: true };
    }

    const users = await db("users", env, { method: "GET" });
    const now = Date.now();
    let sent = 0;

    for (const [uid, u] of Object.entries(users || {})) {
        const n = u?.notifications || {};
        const s = n.settings || {};
        const token = n.fcmToken;

        if (!token || !Object.values(s).some(Boolean)) {
            continue;
        }

        const nextAt = Number(n.nextAt || 0);

        if (nextAt > now) continue;

        const title = "MoveOn 💜";

        const body = s.dailyReminder
            ? "Take a gentle moment for yourself today. 🌱"
            : s.challengeReminder
                ? "Your healing challenge is waiting for you. 🎯"
                : s.moodReminder
                    ? "How are you feeling right now? 😊"
                    : "A calm breathing break could help. 🧘";

        try {
            await sendFCM(
                env,
                token,
                title,
                body,
                { uid, type: "moveon_reminder" }
            );

            sent++;

            await db(
                `users/${encodeURIComponent(uid)}/notifications`,
                env,
                {
                    method: "PATCH",
                    body: JSON.stringify({
                        lastSentAt: now,
                        nextAt:
                            now +
                            (4 + Math.floor(Math.random() * 5)) *
                            60 * 60 * 1000
                    })
                }
            );

        } catch (e) {
            console.error("FCM send", uid, e);
        }
    }

    return { sent };
}


// MOVEON PRIVATE CHAT API. Chat data is accessed through this authenticated Worker.
function cleanPhone(value) { return String(value || '').replace(/[^0-9]/g, '').slice(-10); }
async function phoneLookupKey(phone) {
    const bytes = new TextEncoder().encode(String(phone));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest)).map(x=>x.toString(16).padStart(2,'0')).join('');
}
function chatIdFor(a,b) { return [a,b].sort().join('_'); }

async function chatAuth(request, env) {
    const u = await firebaseUser(bearer(request), env);
    // MoveOn's normal email/social account login is enough. No phone/OTP verification.
    return { uid: u.localId, name: String(u.displayName || u.email || 'MoveOn User').slice(0,60) };
}
async function chatApi(request, env) {
    try {
        const u = await chatAuth(request, env);
        const path = new URL(request.url).pathname;
        const body = request.method === 'POST' ? await request.json().catch(()=>({})) : {};
        const root = 'moveonChat';
        const read = (p) => db(`${root}/${p}`, env);
        const write = (p,v) => db(`${root}/${p}`, env, {method:'PUT',body:JSON.stringify(v)});
        const patch = (p,v) => db(`${root}/${p}`, env, {method:'PATCH',body:JSON.stringify(v)});
        const now = Date.now();

        if (path.endsWith('/create-code')) {
            const active = await read(`users/${u.uid}/activeChat`);
            if (active) return json({error:'You are already connected to someone. End that chat before creating another code.'},409);
            const previousCode = await read(`users/${u.uid}/currentInviteCode`);
            if (previousCode) await write(`inviteCodes/${previousCode}`,null);
            // Short-lived, one-use code. Avoid confusing characters.
            const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
            let code = '';
            for (let attempt=0; attempt<8; attempt++) {
                const bytes = new Uint8Array(8); crypto.getRandomValues(bytes);
                code = Array.from(bytes, b => alphabet[b % alphabet.length]).join('');
                if (!(await read(`inviteCodes/${code}`))) break;
                code = '';
            }
            if (!code) return json({error:'Could not create a code. Please try again.'},503);
            const profile = await db(`users/${encodeURIComponent(u.uid)}`,env);
            const name = String(profile?.name || profile?.displayName || u.name).slice(0,60);
            await write(`inviteCodes/${code}`, {uid:u.uid,name,createdAt:now,expiresAt:now+20*60*1000});
            await write(`users/${u.uid}/currentInviteCode`,code);
            return json({ok:true,code,expiresAt:now+20*60*1000});
        }

        if (path.endsWith('/join-code')) {
            const code = String(body.code||'').toUpperCase().replace(/[^A-Z0-9]/g,'').slice(0,8);
            if (code.length !== 8) return json({error:'Enter the 8-character chat code.'},400);
            const invite = await read(`inviteCodes/${code}`);
            if (!invite?.uid) return json({error:'This code is invalid or has expired.'},404);
            if (invite.uid === u.uid) return json({error:'You cannot join your own code.'},400);
            if (Number(invite.expiresAt||0) < now) {
                await write(`inviteCodes/${code}`,null);
                return json({error:'This code has expired. Ask the other person to generate a new one.'},410);
            }
            const activeA = await read(`users/${u.uid}/activeChat`);
            const activeB = await read(`users/${invite.uid}/activeChat`);
            if (activeA || activeB) return json({error:'You or this person is already connected to someone else. End that chat first.'},409);
            if (await read(`blocks/${u.uid}/${invite.uid}`) || await read(`blocks/${invite.uid}/${u.uid}`)) return json({error:'This user is unavailable.'},403);

            const id = chatIdFor(u.uid, invite.uid);
            const myProfile = await db(`users/${encodeURIComponent(u.uid)}`,env);
            const otherProfile = await db(`users/${encodeURIComponent(invite.uid)}`,env);
            const oldChat = await read(`chats/${id}`) || {};
            const members = {
                [u.uid]: {name:String(myProfile?.name || myProfile?.displayName || u.name).slice(0,60)},
                [invite.uid]: {name:String(otherProfile?.name || otherProfile?.displayName || invite.name || 'MoveOn User').slice(0,60)}
            };
            await patch(`chats/${id}`, {members,createdAt:oldChat.createdAt||now,lastMessage:oldChat.lastMessage||'',lastAt:oldChat.lastAt||now,endedAt:null,endedBy:null,blockedBy:null});
            await write(`users/${u.uid}/activeChat`,id);
            await write(`users/${invite.uid}/activeChat`,id);
            await write(`chatMembers/${u.uid}/${id}`,true);
            await write(`chatMembers/${invite.uid}/${id}`,true);
            await write(`inviteCodes/${code}`,null);
            await write(`users/${invite.uid}/currentInviteCode`,null);
            return json({ok:true,chatId:id,name:members[invite.uid].name});
        }

        if (path.endsWith('/list')) {
            const memberships = await read(`chatMembers/${u.uid}`) || {};
            const activeId = await read(`users/${u.uid}/activeChat`);
            const chats=[];
            for (const id of Object.keys(memberships)) {
                const c=await read(`chats/${id}`); if(!c) continue;
                const other=Object.keys(c.members||{}).find(x=>x!==u.uid);
                chats.push({id,name:c.members?.[other]?.name||'MoveOn User',lastMessage:c.lastMessage||'',lastAt:c.lastAt||c.createdAt||0,otherUid:other,active:activeId===id});
            }
            chats.sort((a,b)=>b.lastAt-a.lastAt);
            return json({chats,activeChat:activeId||null});
        }
        if (path.endsWith('/messages')) {
            const id=String(body.chatId||''); const c=await read(`chats/${id}`);
            if(!c?.members?.[u.uid]) return json({error:'Chat not found or access denied.'},403);
            const msgs=await read(`chats/${id}/messages`)||{};
            return json({messages:Object.entries(msgs).map(([id,m])=>({id,...m})).sort((a,b)=>a.createdAt-b.createdAt).slice(-300)});
        }
        if (path.endsWith('/send')) {
            const id=String(body.chatId||'');
            const text=String(body.message||'').trim().slice(0,2000);
            const imageUrl=String(body.imageUrl||'').slice(0,2500);
            const imageName=String(body.imageName||'Image').slice(0,120);
            const kind=body.kind==='image' && imageUrl ? 'image' : 'text';
            const c=await read(`chats/${id}`);
            if(!text && kind!=='image') return json({error:'Write a message or attach an image first.'},400);
            if(kind==='image' && !imageUrl.startsWith('https://firebasestorage.googleapis.com/')) return json({error:'Invalid image upload.'},400);
            if(!c?.members?.[u.uid] || await read(`users/${u.uid}/activeChat`)!==id) return json({error:'This is not your active chat.'},403);
            const msgId=`${now}_${Math.random().toString(36).slice(2,9)}`;
            const messageData={sender:u.uid,text,kind,createdAt:now,delivered:true,seen:false};
            if(kind==='image'){messageData.imageUrl=imageUrl;messageData.imageName=imageName;}
            await write(`chats/${id}/messages/${msgId}`,messageData);
            await patch(`chats/${id}`,{lastMessage:kind==='image'?'📷 Photo':text.slice(0,120),lastAt:now,lastSender:u.uid});
            return json({ok:true,messageId:msgId,createdAt:now});
        }
        if (path.endsWith('/seen')) {
            const id=String(body.chatId||''); const c=await read(`chats/${id}`);
            if(!c?.members?.[u.uid]) return json({error:'Access denied.'},403);
            const msgs=await read(`chats/${id}/messages`)||{}; const changes={};
            for(const [mid,m] of Object.entries(msgs)) if(m?.sender!==u.uid && !m?.seen) changes[`chats/${id}/messages/${mid}/seen`]=true;
            if(Object.keys(changes).length) await db(root, env, {method:'PATCH',body:JSON.stringify(changes)});
            return json({ok:true});
        }
        if (path.endsWith('/presence')) {
            const id=String(body.chatId||'');
            if(id){const c=await read(`chats/${id}`); if(!c?.members?.[u.uid]) return json({error:'Access denied.'},403);}
            await patch(`presence/${u.uid}`,{online:body.online!==false,typing:!!body.typing,chatId:id||null,updatedAt:now});
            return json({ok:true});
        }
        if (path.endsWith('/status')) {
            const id=String(body.chatId||''); const c=await read(`chats/${id}`);
            if(!c?.members?.[u.uid]) return json({error:'Access denied.'},403);
            const other=Object.keys(c.members).find(x=>x!==u.uid);
            const presence=await read(`presence/${other}`)||{};
            return json({online:!!presence.online && now-(presence.updatedAt||0)<45000,typing:!!presence.typing && presence.chatId===id,updatedAt:presence.updatedAt||0});
        }
        if (path.endsWith('/end')) {
            const id=String(body.chatId||''); const c=await read(`chats/${id}`);
            if(!c?.members?.[u.uid] || await read(`users/${u.uid}/activeChat`)!==id) return json({error:'Active chat not found.'},403);
            const other=Object.keys(c.members).find(x=>x!==u.uid);
            await write(`users/${u.uid}/activeChat`,null); await write(`users/${other}/activeChat`,null);
            await patch(`chats/${id}`,{endedAt:now,endedBy:u.uid});
            return json({ok:true});
        }
        if (path.endsWith('/block')) {
            const target=String(body.uid||''); if(!target||target===u.uid) return json({error:'Invalid user.'},400);
            await write(`blocks/${u.uid}/${target}`,{at:now});
            const id=chatIdFor(u.uid,target); const c=await read(`chats/${id}`);
            if(c){await write(`users/${u.uid}/activeChat`,null);await write(`users/${target}/activeChat`,null);await patch(`chats/${id}`,{endedAt:now,blockedBy:u.uid});}
            return json({ok:true});
        }
        if (path.endsWith('/report')) {
            const target=String(body.uid||''); const reason=String(body.reason||'Inappropriate contact').slice(0,300);
            if(!target||target===u.uid) return json({error:'Invalid user.'},400);
            const reportId=`${u.uid}_${now}`;
            await write(`reports/${target}/${reportId}`,{reportedBy:u.uid,reason,createdAt:now});
            return json({ok:true});
        }
        return json({error:'Unknown chat action.'},404);
    } catch(e) { return json({error:e?.message||'Chat service error.'},401); }
}


// MOVEON HIRING APPLICATION API
async function hiringApi(request, env) {
    try {
        const u = await firebaseUser(bearer(request), env);
        const url = new URL(request.url);
        if (url.pathname === "/api/hiring/apply" && request.method === "POST") {
            const b = await request.json();
            const clean = (v, max=180) => String(v ?? "").trim().slice(0,max);
            const name = clean(b.name,80);
            const email = clean(b.email,120).toLowerCase();
            const mobile = clean(b.mobile,20);
            const age = clean(b.age,3);
            const education = clean(b.education,120);
            if (!/^\d{1,3}$/.test(age) || Number(age) < 18 || Number(age) > 100) {
                return json({error:"Applicants must be between 18 and 100 years old."},400);
            }
            const skills = clean(b.skills,600);
            const experience = clean(b.experience,500);
            if (!name || !email || !mobile || !age || !education || !skills) {
                return json({error:"Please complete all required fields."},400);
            }
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({error:"Enter a valid email address."},400);
            if (!/^[0-9+\-\s()]{8,18}$/.test(mobile)) return json({error:"Enter a valid mobile number."},400);
            const id = `${Date.now()}_${Math.random().toString(36).slice(2,10)}`;
            const application = {id, name, email, mobile, age, education, skills, experience, applicantUid:u.localId, applicantAccountEmail:u.email||"", createdAt:new Date().toISOString(), status:"New"};
            await db(`hiringApplications/${id}`,env,{method:"PUT",body:JSON.stringify(application)});
            return json({ok:true,message:"Application submitted successfully."});
        }
        if (url.pathname === "/api/hiring/applications" && request.method === "GET") {
            if (!isOwner(u,env)) return json({error:"Owner access only."},403);
            const records = await db("hiringApplications",env,{method:"GET"}) || {};
            const applications = Object.values(records).filter(Boolean).sort((a,b)=>String(b.createdAt||"").localeCompare(String(a.createdAt||"")));
            return json({ok:true,total:applications.length,applications:applications.slice(0,500)});
        }
        return json({error:"Unknown hiring action."},404);
    } catch(e) {
        return json({error:e?.message||"Hiring service error."},401);
    }
}




// MOVEON HORROR ZONE — media stored in Cloudflare R2, post metadata in Firebase RTDB.
// Public feed/media reads; only the verified owner can upload or delete.
async function horrorZoneApi(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const maxBytes = 100 * 1024 * 1024;
    const allowedTypes = new Set([
        "video/mp4", "video/webm", "video/quicktime",
        "image/jpeg", "image/png", "image/webp"
    ]);
    const cleanText = (v, max=180) => String(v ?? "").trim().slice(0,max);

    try {
        if (!env.HORROR_BUCKET) return json({error:"R2 bucket binding HORROR_BUCKET is missing."},500);

        // Public read endpoint: the app's feed can be viewed by all visitors.
        if (path === "/api/horror/posts" && request.method === "GET") {
            const records = await db("horrorZone/posts", env, {method:"GET"}) || {};
            const posts = Object.entries(records)
                .filter(([id,p]) => p && p.status !== "deleted")
                .map(([id,p]) => ({id, ...p}))
                .sort((a,b) => Number(b.createdAt||0)-Number(a.createdAt||0))
                .slice(0,200);
            return json({ok:true,posts});
        }

        // Public media proxy; bucket itself remains private and is not exposed directly.
        if (path.startsWith("/api/horror/media/") && request.method === "GET") {
            const key = decodeURIComponent(path.slice("/api/horror/media/".length));
            if (!key || key.includes("..") || key.includes("/") || key.includes("\\")) return json({error:"Invalid media key."},400);
            const object = await env.HORROR_BUCKET.get(key);
            if (!object) return new Response("Not found", {status:404, headers:cors()});
            const headers = new Headers(cors());
            headers.set("Content-Type", object.httpMetadata?.contentType || "application/octet-stream");
            headers.set("Cache-Control", "public, max-age=86400");
            headers.set("Content-Length", String(object.size));
            headers.set("X-Content-Type-Options", "nosniff");
            return new Response(object.body, {status:200,headers});
        }

        const user = await firebaseUser(bearer(request), env);
        if (!isOwner(user, env)) return json({error:"Only the verified MoveOn owner can manage Horror Zone uploads."},403);

        if (path === "/api/horror/upload" && request.method === "POST") {
            const type = String(request.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
            const length = Number(request.headers.get("Content-Length") || 0);
            const decodeHeader = (value) => { try { return decodeURIComponent(String(value || "")); } catch { return String(value || ""); } };
            const caption = cleanText(decodeHeader(request.headers.get("X-Horror-Caption")),500);
            const fileName = cleanText(decodeHeader(request.headers.get("X-File-Name") || "horror-media"),120);
            if (!allowedTypes.has(type)) return json({error:"Only MP4, WebM, MOV videos and JPG, PNG, WebP images are allowed."},415);
            if (length > maxBytes) return json({error:"Maximum upload size is 100 MB."},413);
            if (!request.body) return json({error:"Select a file first."},400);
            const id = crypto.randomUUID();
            const ext = ({"video/mp4":"mp4","video/webm":"webm","video/quicktime":"mov","image/jpeg":"jpg","image/png":"png","image/webp":"webp"})[type];
            const key = `${id}.${ext}`;
            const object = await env.HORROR_BUCKET.put(key, request.body, {
                httpMetadata: {contentType:type, cacheControl:"public, max-age=86400"},
                customMetadata: {uploadedBy:user.localId, originalName:fileName}
            });
            const post = {
                mediaKey:key,
                mediaType:type.startsWith("video/") ? "video" : "image",
                contentType:type,
                caption,
                ownerUid:user.localId,
                ownerName:cleanText(user.displayName || "MoveOn",60),
                createdAt:Date.now(),
                size:Number(object?.size || length || 0),
                status:"published"
            };
            try {
                await db(`horrorZone/posts/${id}`, env, {method:"PUT",body:JSON.stringify(post)});
            } catch (e) {
                await env.HORROR_BUCKET.delete(key).catch(()=>{});
                throw e;
            }
            return json({ok:true,post:{id,...post,mediaUrl:`/api/horror/media/${encodeURIComponent(key)}`}});
        }

        if (path.startsWith("/api/horror/delete/") && request.method === "DELETE") {
            const id = path.slice("/api/horror/delete/".length).replace(/[^a-zA-Z0-9_-]/g,"");
            if (!id) return json({error:"Invalid post ID."},400);
            const post = await db(`horrorZone/posts/${id}`,env,{method:"GET"});
            if (!post) return json({error:"Post not found."},404);
            if (post.mediaKey) await env.HORROR_BUCKET.delete(post.mediaKey);
            await db(`horrorZone/posts/${id}`,env,{method:"DELETE"});
            return json({ok:true});
        }

        return json({error:"Unknown Horror Zone action."},404);
    } catch (e) {
        console.error("Horror Zone API", e);
        return json({error:e?.message || "Horror Zone service error."},500);
    }
}


// MAIN WORKER ROUTER
export default {
    async scheduled(controller, env, ctx) {
        ctx.waitUntil(scheduledNotifications(env));
    },

    async fetch(request, env) {
        const p = new URL(request.url).pathname;

        if (request.method === "OPTIONS") {
            return options();
        }

        if (p.startsWith("/api/horror/")) {
            return horrorZoneApi(request, env);
        }

        if (p.startsWith("/api/hiring/")) {
            return hiringApi(request, env);
        }

        if (p.startsWith("/api/chat/")) {
            return chatApi(request, env);
        }

        if (p === "/api/premium/status") {
            return premiumStatus(request, env);
        }

        if (p === "/api/premium/create-subscription") {
            return createSubscription(request, env);
        }

        if (p === "/api/premium/confirm-subscription") {
            return confirmSubscription(request, env);
        }

        if (p === "/api/premium/webhook") {
            return webhook(request, env);
        }

        if (p === "/api/ex-roleplay") {
            return exRoleplay(request, env);
        }

        if (p === "/api/ex-roleplay-image") {
            return image(request, env);
        }

        return env.ASSETS.fetch(request);
    }
};
