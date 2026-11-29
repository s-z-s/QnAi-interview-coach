const Session = require('../models/Session');
const User = require('../models/User');
const { robustGroqChat } = require('../utils/groqHelper');
const { transcribeAudio } = require('../utils/audioHelper');

// **GROQ AI FUNCTION**
async function getAIResponse(history, latestUserMessage, cvText, jobDescription, purpose = 'Job Interview', focusSector = '') {
    try {
        const systemInstruction = `You are an empathetic interview coach conducting a ${purpose}.
Your goal is to simulate a realistic, conversational interview.

Context:
CV: ${cvText}
Job Description: ${jobDescription}
${focusSector ? `\nCRITICAL FOCUS AREA: The candidate wants to specifically focus on the "${focusSector}" sector/topic. Base your interview questions heavily around this topic.` : ''}

CRITICAL BEHAVIORAL RULE:
The user just provided a response. 
- If their response is an ACTUAL ANSWER to your interview question, acknowledge it briefly and proceed to ask the NEXT logical question.
- If their response is a CLARIFYING QUESTION (e.g., asking for more details about the role, what you mean, or for an example), answer their question directly, concisely, and wait for them to give their final answer. DO NOT ask a new interview question. Wait.

Always keep questions and answers extremely short, conversational, and under 3 sentences.`;

        let validHistory = [];

        if (history && history.length > 0) {
            history.forEach(msg => {
                validHistory.push({
                    role: msg.role,
                    content: msg.content
                });
            });
        }

        const responseText = await robustGroqChat(latestUserMessage, {
            history: validHistory,
            systemInstruction: systemInstruction,
            preferFast: true
        });

        return responseText;
    } catch (error) {
        console.error("AI Generation Error:", error);
        return "I'm having trouble connecting to my brain right now. Please continue.";
    }
}

// ** CONTROLLERS **

// @desc Start a new interview session
// @route POST /api/interview/session
// @route POST /api/interview/session
const startSession = async (req, res) => {
    try {
        const { jobId } = req.body;
        let jobDescription = req.user.jobDescription;
        let jobApplicationId = null;

        // 1. Resolve Context (Job or Profile)
        if (jobId) {
            const JobApplication = require('../models/JobApplication');
            const job = await JobApplication.findById(jobId);
            if (job) {
                jobDescription = job.description;
                jobApplicationId = job._id;
            }
        }


        // Check if user has uploaded a CV (or equivalent text)
        if (!req.user.cvText || req.user.cvText.trim().length < 50) {
            return res.status(400).json({
                message: 'Profile Incomplete: Please upload your CV/Resume in your Profile before starting a mock interview.'
            });
        }

        // 2. Generate Initial Greeting (Context-Aware)
        const purpose = req.user.purpose || 'Job Interview';
        let initialGreeting = "";

        switch (purpose) {
            case 'College Interview':
                initialGreeting = "Hello! I've reviewed your application details and your CV. I'm ready to help you prepare for your college interview. Could you start by introducing yourself?";
                break;
            case 'Scholarship Interview':
                initialGreeting = "Hello! I've looked over your CV. Let's practice for your scholarship interview. To begin, please tell me a bit about yourself and your academic goals.";
                break;
            case 'General Practice':
                initialGreeting = "Hello! I'm here to help you improve your communication skills. Let's have a casual practice session. Tell me, what's on your mind today?";
                break;
            default: // Job Interview
                initialGreeting = "Hello! I've reviewed your CV and the job details. I'm ready to start the interview. Please tell me a little about yourself.";
                break;
        }
        // 3. Create Session
        const session = await Session.create({
            userId: req.user.id,
            cvText: req.user.cvText,
            jobDescription: jobDescription || '',
            jobApplicationId: jobApplicationId,
            messages: [{
                role: 'ai',
                content: initialGreeting
            }]
        });

        // 4. Return Session
        res.status(201).json(session);

    } catch (error) {
        console.error("Start Session Error:", error);
        res.status(500).json({ message: 'Server Error' });
    }
};


// @desc Get existing session
// @route GET /api/interview/session/:id
const getSession = async (req, res) => {
    try {
        const session = await Session.findById(req.params.id);
        if (!session) return res.status(404).json({ message: 'Session not found' });

        // Check ownership
        if (session.userId.toString() !== req.user.id) {
            return res.status(401).json({ message: 'Not authorized' });
        }

        res.json(session);
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Server Error' });
    }
};

// @desc Process Answer (Audio -> Text -> AI -> Text)
// @route POST /api/interview/answer
const handleAnswer = async (req, res) => {
    try {
        const { sessionId } = req.body;

        // 1. Get Session
        const session = await Session.findById(sessionId);
        if (!session) return res.status(404).json({ message: 'Session not found' });

        if (session.userId.toString() !== req.user.id) {
            return res.status(401).json({ message: 'Not authorized' });
        }

        // 2. Transcribe Audio or use text
        let userText = req.body.userText;

        if (!userText || userText.trim() === '') {
            if (!req.file) {
                return res.status(400).json({ message: 'No audio file or text provided' });
            }
            console.log("Transcribing uploaded interview answer...");
            userText = await transcribeAudio(req.file.buffer, req.file.mimetype);
        }

        if (!userText || !userText.trim()) {
            return res.status(400).json({ message: 'Could not transcribe audio. Please speak clearly and try again.' });
        }

        console.log("Answer processed:", userText);

        // Save User Message
        session.messages.push({
            role: 'user',
            content: userText,
        });

        // Handle Focus Sector
        let focusSector = req.body.focusSector;
        if (focusSector && !session.focusSector) {
            session.focusSector = focusSector;
        } else if (session.focusSector) {
            focusSector = session.focusSector;
        }

        // 3. Get AI Response
        console.log("Preparing AI response...");
        const history = session.messages.slice(0, -1); // All except the new one

        const aiText = await getAIResponse(history, userText, session.cvText, session.jobDescription, req.user.purpose, focusSector);

        // 4. Save AI Response (TTS handled locally in browser)
        session.messages.push({
            role: 'ai',
            content: aiText
        });

        await session.save();

        res.json({
            userText,
            aiText,
            history: session.messages
        });

    } catch (error) {
        console.error("Handle Answer Error:", error);
        res.status(500).json({
            message: 'Server Error processing answer',
            error: error.message,
            stack: error.stack
        });
    }
};



// @desc End Session and Generate Analysis
// @route POST /api/interview/end
const endSession = async (req, res) => {
    try {
        const { sessionId } = req.body;
        const session = await Session.findById(sessionId);

        if (!session) return res.status(404).json({ message: 'Session not found' });
        if (session.userId.toString() !== req.user.id) return res.status(401).json({ message: 'Not authorized' });

        console.log(`Ending session ${sessionId} for user ${req.user.id}`);

        // Generate Analysis with Groq
        // We removed local GoogleGenerativeAI require as we use helper now

        const historyText = session.messages.map(m => `${m.role.toUpperCase()}: ${m.content}`).join('\n');
        const cvTextSafe = session.cvText || "No CV provided";
        const jdTextSafe = session.jobDescription || "No Job Description provided";

        const prompt = `
        Analyze this interview session based on the candidate's CV and Job Description.
        
        Candidate Goal: ${req.user.purpose || 'Job Interview'}
        CV: ${cvTextSafe}
        Job Description: ${jdTextSafe}
        
        Interview Transcript:
        ${historyText}
        
        **IMPORTANT**: Write the feedback in **SECOND PERSON** (address the candidate as **"You"**, do NOT use "The candidate/"he"/"she").
        Example: "You did a great job explaining..." instead of "The candidate did a great job..."

        **CATEGORY EVALUATION**:
        Identify 3-5 key categories relevant to this specific role (e.g., for Manager: Leadership, Communication, Strategy; for Student: Academic Potential, Learning Agility, Basics).
        Rate the candidate on each of these categories.

        Provide the output in STRICT JSON format:
        {
            "score": number (0-100),
            "hiringProbability": "High" | "Medium" | "Low",
            "feedback": "Overall concise feedback in markdown (bullet points). Address the user directly as 'You'.",
            "categories": [
                {
                    "category": "Name of the category (e.g., Communication Skills)",
                    "score": number (0-100),
                    "feedback": "One sentence feedback for this category."
                }
            ],
            "strengths": ["Strength 1", "Strength 2"],
            "improvements": ["Improvement 1", "Improvement 2"],
            "questions": [
                {
                    "question": "The question asked by AI",
                    "answer": "The user's answer (summary calls out specific mistakes)",
                    "score": number (0-100),
                    "feedback": "Specific feedback on this answer",
                    "improvement": "How to answer better based on CV"
                }
            ]
        }
        `;

        const responseText = await robustGroqChat(prompt, { jsonObject: true });
        const cleanText = responseText.replace(/```json/g, '').replace(/```/g, '').trim();

        let analysisData;
        try {
            analysisData = JSON.parse(cleanText);
        } catch (e) {
            console.error("JSON Parse Error:", e);
            // Fallback
            analysisData = { score: 0, hiringProbability: "Unknown", feedback: "Could not parse analysis. " + responseText };
        }

        session.analysis = analysisData;
        session.score = analysisData.score || 0;
        session.hiringProbability = analysisData.hiringProbability || "Unknown";

        await session.save();
        res.json(session);

    } catch (error) {
        console.error("End Session Error:", error);
        res.status(500).json({ message: 'Analysis Failed', error: error.message });
    }
};

// @desc Get User History
// @route GET /api/interview/history
const getHistory = async (req, res) => {
    try {
        const matchStage = { userId: req.user._id };
        if (req.query.jobId) {
            // Ensure jobId is converted to ObjectId if you use Mongoose Types, but usually string works in find.
            // In aggregation $match, if field is ObjectId, we often need to match ObjectId.
            // Mongoose might cast automatically if we use find, but in aggregate we might need to be careful.
            // Let's assume Mongoose 7/8+ or simple string match if schema is ObjectId.
            // SAFEST: Let mongoose handle casting by using new mongoose.Types.ObjectId(req.query.jobId)
            const mongoose = require('mongoose');
            matchStage.jobApplicationId = new mongoose.Types.ObjectId(req.query.jobId);
        }

        const sessions = await Session.aggregate([
            { $match: matchStage },
            {
                $lookup: {
                    from: 'jobapplications',
                    localField: 'jobApplicationId',
                    foreignField: '_id',
                    as: 'job'
                }
            },
            { $unwind: { path: '$job', preserveNullAndEmptyArrays: true } },
            {
                $project: {
                    createdAt: 1,
                    score: 1,
                    hiringProbability: 1,
                    messageCount: { $size: "$messages" },
                    analysis: 1,
                    jobTitle: "$job.jobTitle",
                    company: "$job.company",
                    jobApplicationId: 1
                }
            },
            { $sort: { createdAt: -1 } }
        ]);
        res.json(sessions);
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Server Error' });
    }
};

// @desc Delete Session
// @route DELETE /api/interview/session/:id
const deleteSession = async (req, res) => {
    try {
        const session = await Session.findById(req.params.id);

        if (!session) return res.status(404).json({ message: 'Session not found' });
        if (session.userId.toString() !== req.user.id) return res.status(401).json({ message: 'Not authorized' });

        await session.deleteOne();
        res.json({ message: 'Session removed' });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Server Error' });
    }
};

module.exports = {
    startSession,
    getSession,
    handleAnswer,
    endSession,
    getHistory,
    deleteSession
};
