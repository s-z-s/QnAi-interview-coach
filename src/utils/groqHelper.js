const Groq = require("groq-sdk");

const MODEL_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const NON_CHAT_MODEL_REGEX = /whisper|tts|orpheus|guard|safeguard|embed/i;

// Ordered by quality + reliability for analysis and question generation
const QUALITY_MODEL_PREFERENCE = [
    "llama-3.3-70b-versatile",
    "openai/gpt-oss-120b",
    "qwen/qwen3-32b",
    "meta-llama/llama-4-maverick-17b-128e-instruct",
    "meta-llama/llama-4-scout-17b-16e-instruct",
    "llama-3.1-8b-instant",
    "openai/gpt-oss-20b"
];

// Ordered by lowest latency for real-time interview turns
const FAST_MODEL_PREFERENCE = [
    "llama-3.1-8b-instant",
    "openai/gpt-oss-20b",
    "meta-llama/llama-4-scout-17b-16e-instruct",
    "llama-3.3-70b-versatile",
    "openai/gpt-oss-120b"
];

const WHISPER_MODEL_PREFERENCE = [
    "whisper-large-v3-turbo",
    "whisper-large-v3"
];

let cachedModels = null;
let cachedAt = 0;
let cachedApiKey = null;

function getGroqClient() {
    let apiKey = process.env.GROQ_API_KEY?.trim();
    if (!apiKey) {
        require("dotenv").config({ override: true });
        apiKey = process.env.GROQ_API_KEY?.trim();
    }
    if (!apiKey) {
        throw new Error("GROQ_API_KEY is not set in .env");
    }
    return { client: new Groq({ apiKey }), apiKey };
}

function clearModelCache() {
    cachedModels = null;
    cachedAt = 0;
    cachedApiKey = null;
}

async function fetchAllActiveGroqModels(forceRefresh = false) {
    const { client, apiKey } = getGroqClient();
    const now = Date.now();

    if (
        !forceRefresh &&
        cachedModels &&
        cachedApiKey === apiKey &&
        now - cachedAt < MODEL_CACHE_TTL_MS
    ) {
        return cachedModels;
    }

    const response = await client.models.list();
    const rawModels = Array.isArray(response?.data) ? response.data : [];
    const activeModels = rawModels.filter((model) => model && model.id && model.active !== false);

    cachedModels = activeModels;
    cachedAt = now;
    cachedApiKey = apiKey;

    console.log(
        "Discovered active Groq models:",
        activeModels.map((m) => m.id).join(", ")
    );

    return activeModels;
}

/**
 * Calls Groq's GET /openai/v1/models endpoint via groq-sdk to discover
 * currently active chat-completion models available to the configured API key.
 */
async function getAvailableGroqModels(forceRefresh = false) {
    const activeModels = await fetchAllActiveGroqModels(forceRefresh);
    const chatModels = activeModels.filter((model) => !NON_CHAT_MODEL_REGEX.test(model.id));

    if (chatModels.length === 0) {
        throw new Error("No active Groq chat models available for this API key");
    }

    return chatModels;
}

async function getAvailableGroqWhisperModels(forceRefresh = false) {
    const activeModels = await fetchAllActiveGroqModels(forceRefresh);
    const whisperModels = activeModels.filter((model) => /whisper/i.test(model.id));

    if (whisperModels.length === 0) {
        throw new Error("No active Groq Whisper models available for this API key");
    }

    const rankMap = new Map(WHISPER_MODEL_PREFERENCE.map((id, idx) => [id, idx]));
    return [...whisperModels].sort((a, b) => {
        const rankA = rankMap.has(a.id) ? rankMap.get(a.id) : Number.MAX_SAFE_INTEGER;
        const rankB = rankMap.has(b.id) ? rankMap.get(b.id) : Number.MAX_SAFE_INTEGER;
        return rankA - rankB;
    });
}

/**
 * Detects real audio container format from buffer magic bytes (because browser
 * MediaRecorder wrappers like react-media-recorder often mislabel WebM as .wav).
 */
function detectAudioFormat(buffer, mimetype = "") {
    if (Buffer.isBuffer(buffer) && buffer.length >= 4) {
        // WebM / Matroska EBML header
        if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
            return { ext: "webm", mime: "audio/webm", googleEncoding: "WEBM_OPUS", sampleRateHertz: 48000 };
        }
        // Ogg container
        if (buffer.subarray(0, 4).toString("ascii") === "OggS") {
            return { ext: "ogg", mime: "audio/ogg", googleEncoding: "OGG_OPUS", sampleRateHertz: 48000 };
        }
        // RIFF / WAVE PCM
        if (
            buffer.length >= 12 &&
            buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
            buffer.subarray(8, 12).toString("ascii") === "WAVE"
        ) {
            const rawRate = buffer.length >= 28 ? buffer.readUInt32LE(24) : 16000;
            const sampleRateHertz = rawRate >= 8000 && rawRate <= 192000 ? rawRate : 16000;
            return { ext: "wav", mime: "audio/wav", googleEncoding: "LINEAR16", sampleRateHertz };
        }
        // MP4 / M4A container
        if (buffer.length >= 8 && buffer.subarray(4, 8).toString("ascii") === "ftyp") {
            return { ext: "mp4", mime: "audio/mp4" };
        }
        // MP3 (ID3 tag or MPEG frame sync)
        if (
            buffer.subarray(0, 3).toString("ascii") === "ID3" ||
            (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0)
        ) {
            return { ext: "mp3", mime: "audio/mpeg", googleEncoding: "MP3", sampleRateHertz: 44100 };
        }
    }

    const lowerMime = (mimetype || "").toLowerCase();
    if (lowerMime.includes("webm")) {
        return { ext: "webm", mime: "audio/webm", googleEncoding: "WEBM_OPUS", sampleRateHertz: 48000 };
    }
    if (lowerMime.includes("ogg")) {
        return { ext: "ogg", mime: "audio/ogg", googleEncoding: "OGG_OPUS", sampleRateHertz: 48000 };
    }
    if (lowerMime.includes("mp4") || lowerMime.includes("m4a")) {
        return { ext: "mp4", mime: "audio/mp4" };
    }
    if (lowerMime.includes("mpeg") || lowerMime.includes("mp3")) {
        return { ext: "mp3", mime: "audio/mpeg", googleEncoding: "MP3", sampleRateHertz: 44100 };
    }
    if (lowerMime.includes("wav")) {
        return { ext: "wav", mime: "audio/wav", googleEncoding: "LINEAR16", sampleRateHertz: 16000 };
    }

    return { ext: "webm", mime: "audio/webm" };
}

function rankModels(models, preferFast = false) {
    const preferenceList = preferFast ? FAST_MODEL_PREFERENCE : QUALITY_MODEL_PREFERENCE;
    const rankMap = new Map(preferenceList.map((id, idx) => [id, idx]));

    return [...models].sort((a, b) => {
        const rankA = rankMap.has(a.id) ? rankMap.get(a.id) : Number.MAX_SAFE_INTEGER;
        const rankB = rankMap.has(b.id) ? rankMap.get(b.id) : Number.MAX_SAFE_INTEGER;
        if (rankA !== rankB) return rankA - rankB;

        const ctxA = a.context_window || 0;
        const ctxB = b.context_window || 0;
        if (ctxA !== ctxB) return ctxB - ctxA;

        return (b.created || 0) - (a.created || 0);
    });
}

function stripReasoningTags(text) {
    if (!text) return "";
    return text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
}

/**
 * robustGroqChat
 * Handles conversational state and single-turn prompts using the Groq API,
 * dynamically querying /models and falling back across available models.
 *
 * @param {string} prompt - The text prompt (for single turn) or new message (for chat)
 * @param {object} options - { systemInstruction, history, preferFast, jsonObject, temperature }
 */
const robustGroqChat = async (prompt, options = {}) => {
    const { client } = getGroqClient();

    const messages = [];

    if (options.systemInstruction) {
        messages.push({ role: "system", content: options.systemInstruction });
    }

    if (Array.isArray(options.history)) {
        options.history.forEach((msg) => {
            if (!msg || !msg.content) return;
            messages.push({
                role: msg.role === "ai" ? "assistant" : "user",
                content: msg.content
            });
        });
    }

    messages.push({ role: "user", content: prompt });

    const availableModels = await getAvailableGroqModels();
    const orderedModels = rankModels(availableModels, Boolean(options.preferFast));

    let lastError = null;

    for (const modelInfo of orderedModels) {
        try {
            const payload = {
                model: modelInfo.id,
                messages,
                temperature: options.temperature ?? 0.7
            };

            if (options.jsonObject) {
                payload.response_format = { type: "json_object" };
            }

            console.log(`Sending request to Groq (model: ${modelInfo.id})...`);
            const completion = await client.chat.completions.create(payload);
            const rawContent = completion.choices?.[0]?.message?.content || "";
            return stripReasoningTags(rawContent);
        } catch (error) {
            lastError = error;
            const status = error?.status;
            console.error(
                `Groq Request Error (model: ${modelInfo.id}, status: ${status || "unknown"}):`,
                error.message
            );

            // Fail immediately on auth errors rather than trying other models
            if (status === 401 || status === 403) {
                throw error;
            }

            // Refresh model cache if the model was deprecated/not found
            if (status === 404 || status === 400) {
                clearModelCache();
            }
        }
    }

    throw lastError || new Error("All available Groq chat models failed");
};

/**
 * Transcribes an audio buffer using available Groq Whisper models.
 */
const transcribeAudioWithGroq = async (audioBuffer, mimetype = "") => {
    const { client } = getGroqClient();
    const format = detectAudioFormat(audioBuffer, mimetype);
    const whisperModels = await getAvailableGroqWhisperModels();

    let lastError = null;

    for (const modelInfo of whisperModels) {
        try {
            const file = await Groq.toFile(audioBuffer, `audio.${format.ext}`, {
                type: format.mime
            });

            console.log(`Transcribing audio (${audioBuffer.length} bytes, ${format.ext}) via Groq (${modelInfo.id})...`);
            const transcription = await client.audio.transcriptions.create({
                file,
                model: modelInfo.id,
                response_format: "json",
                language: "en"
            });

            return (transcription?.text || "").trim();
        } catch (error) {
            lastError = error;
            const status = error?.status;
            console.error(
                `Groq Whisper Error (model: ${modelInfo.id}, status: ${status || "unknown"}):`,
                error.message
            );
            if (status === 401 || status === 403) {
                throw error;
            }
            if (status === 404 || status === 400) {
                clearModelCache();
            }
        }
    }

    throw lastError || new Error("All available Groq Whisper models failed");
};

module.exports = {
    robustGroqChat,
    transcribeAudioWithGroq,
    detectAudioFormat,
    getAvailableGroqModels,
    clearModelCache
};
