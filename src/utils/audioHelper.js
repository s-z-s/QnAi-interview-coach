const { transcribeAudioWithGroq } = require("./groqHelper");

/**
 * Transcribes an uploaded audio buffer using Groq Whisper.
 */
async function transcribeAudio(audioBuffer, mimetype = "") {
    return transcribeAudioWithGroq(audioBuffer, mimetype);
}

module.exports = { transcribeAudio };
