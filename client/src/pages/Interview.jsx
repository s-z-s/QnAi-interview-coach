import { useState, useEffect, useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import ReactMarkdown from 'react-markdown';
import api from '../services/api';
import Modal from '../components/Modal';

const Interview = () => {
    const { id } = useParams();
    const navigate = useNavigate();
    const [session, setSession] = useState(null);
    const [messages, setMessages] = useState([]);
    const [isProcessing, setProcessing] = useState(false);
    const [aiSpeaking, setAiSpeaking] = useState(false);

    // Recording State (uploaded on stop, no live streaming STT)
    const [isRecording, setIsRecording] = useState(false);

    // Overlay State
    const [hasStarted, setHasStarted] = useState(false);
    const [pendingGreeting, setPendingGreeting] = useState('');
    const [focusSector, setFocusSector] = useState('');

    // Modal State
    const [showEndModal, setShowEndModal] = useState(false);

    const mediaRecorderRef = useRef(null);
    const streamRef = useRef(null);
    const audioChunksRef = useRef([]);
    const recordingMimeRef = useRef('audio/webm');
    const utteranceRef = useRef(null);

    useEffect(() => {
        fetchSession();

        // Pre-warm local browser speech synthesis voice list
        if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
            window.speechSynthesis.getVoices();
        }

        return () => {
            if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
                window.speechSynthesis.cancel();
            }
            if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
                mediaRecorderRef.current.stop();
            }
            if (streamRef.current) {
                streamRef.current.getTracks().forEach(track => track.stop());
            }
        };
    }, [id]);

    const fetchSession = async () => {
        try {
            const res = await api.get(`/interview/session/${id}`);
            setSession(res.data);
            setMessages(res.data.messages || []);

            if (res.data.messages && res.data.messages.length === 1) {
                const greeting = res.data.messages[0];
                if (greeting.role === 'ai' && greeting.content) {
                    setPendingGreeting(greeting.content);
                }
            }
        } catch (error) {
            console.error(error);
            navigate('/');
        }
    };

    const stopSpeaking = () => {
        if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
            window.speechSynthesis.cancel();
        }
        utteranceRef.current = null;
        setAiSpeaking(false);
    };

    const speakText = (text) => {
        if (!text || typeof window === 'undefined' || !('speechSynthesis' in window)) {
            return;
        }

        try {
            window.speechSynthesis.cancel();

            // Strip markdown formatting so local TTS reads cleanly
            const cleanText = text
                .replace(/[*_`#>-]/g, ' ')
                .replace(/\s+/g, ' ')
                .trim();

            if (!cleanText) return;

            const utterance = new SpeechSynthesisUtterance(cleanText);
            const voices = window.speechSynthesis.getVoices();
            const preferredVoice =
                voices.find(v => v.lang.startsWith('en') && /natural|neural|google|aria|jenny|samantha/i.test(v.name)) ||
                voices.find(v => v.lang.startsWith('en-US')) ||
                voices.find(v => v.lang.startsWith('en'));

            if (preferredVoice) {
                utterance.voice = preferredVoice;
            }
            utterance.lang = 'en-US';
            utterance.rate = 1.0;

            utterance.onstart = () => setAiSpeaking(true);
            utterance.onend = () => {
                utteranceRef.current = null;
                setAiSpeaking(false);
            };
            utterance.onerror = () => {
                utteranceRef.current = null;
                setAiSpeaking(false);
            };

            utteranceRef.current = utterance;
            setAiSpeaking(true);
            window.speechSynthesis.speak(utterance);
        } catch (e) {
            console.error('Local TTS error:', e);
            setAiSpeaking(false);
        }
    };

    const startRecording = async () => {
        try {
            stopSpeaking();

            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            streamRef.current = stream;
            audioChunksRef.current = [];

            const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
                ? 'audio/webm;codecs=opus'
                : MediaRecorder.isTypeSupported('audio/webm')
                    ? 'audio/webm'
                    : MediaRecorder.isTypeSupported('audio/mp4')
                        ? 'audio/mp4'
                        : '';

            recordingMimeRef.current = mimeType || 'audio/webm';
            const recorder = mimeType
                ? new MediaRecorder(stream, { mimeType })
                : new MediaRecorder(stream);

            mediaRecorderRef.current = recorder;

            recorder.addEventListener('dataavailable', (e) => {
                if (e.data && e.data.size > 0) {
                    audioChunksRef.current.push(e.data);
                }
            });

            recorder.addEventListener('stop', () => {
                if (streamRef.current) {
                    streamRef.current.getTracks().forEach(track => track.stop());
                    streamRef.current = null;
                }

                const blob = new Blob(audioChunksRef.current, { type: recordingMimeRef.current });
                audioChunksRef.current = [];
                sendAudioAnswer(blob);
            });

            recorder.start();
            setIsRecording(true);
        } catch (e) {
            console.error('Mic access denied:', e);
            alert('Could not access microphone.');
        }
    };

    const stopRecording = () => {
        if (!mediaRecorderRef.current || mediaRecorderRef.current.state === 'inactive') return;
        setIsRecording(false);
        mediaRecorderRef.current.stop();
    };

    const sendAudioAnswer = async (audioBlob) => {
        if (!audioBlob || audioBlob.size === 0) {
            alert('No audio recorded. Please try again.');
            return;
        }

        setProcessing(true);

        try {
            const ext = recordingMimeRef.current.includes('mp4') ? 'mp4' : 'webm';
            const formData = new FormData();
            formData.append('audio', audioBlob, `answer.${ext}`);
            formData.append('sessionId', id);
            if (focusSector) {
                formData.append('focusSector', focusSector);
            }

            const res = await api.post('/interview/answer', formData, {
                headers: { 'Content-Type': 'multipart/form-data' }
            });

            setMessages(res.data.history);

            if (res.data.aiText) {
                speakText(res.data.aiText);
            }
        } catch (error) {
            console.error(error);
            alert(error.response?.data?.message || 'Failed to submit answer');
        } finally {
            setProcessing(false);
        }
    };

    const handleStartInterview = () => {
        setHasStarted(true);
        if (pendingGreeting) {
            setTimeout(() => speakText(pendingGreeting), 100);
            setPendingGreeting('');
        }
    };

    const confirmEndInterview = () => {
        setShowEndModal(true);
    };

    const handleEndInterview = async () => {
        setShowEndModal(false);
        stopSpeaking();
        setProcessing(true);
        try {
            await api.post('/interview/end', { sessionId: id });
            navigate(`/analysis/${id}`);
        } catch (error) {
            console.error('End Interview Error:', error);
        } finally {
            setProcessing(false);
        }
    };

    if (!session) return <div className="container" style={{ paddingTop: '4rem', textAlign: 'center' }}>Loading...</div>;

    // Join Overlay
    if (!hasStarted) {
        return (
            <div style={{
                height: '100vh',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                background: 'var(--bg-primary)'
            }}>
                <div className="glass-panel" style={{ padding: '3rem', textAlign: 'center', maxWidth: '400px' }}>
                    <h1 style={{ marginBottom: '1rem' }}>Ready?</h1>
                    <p style={{ color: 'var(--text-secondary)', marginBottom: '1rem' }}>
                        Click to join the interview call. The AI interviewer will greet you immediately.
                    </p>

                    <div style={{ marginBottom: '2rem', textAlign: 'left' }}>
                        <label style={{ display: 'block', marginBottom: '0.5rem', fontSize: '0.9rem', color: 'var(--text-secondary)' }}>
                            Focus Sector / Area (Optional):
                        </label>
                        <input
                            type="text"
                            value={focusSector}
                            onChange={(e) => setFocusSector(e.target.value)}
                            placeholder="e.g. Strategy, System Design, Communication"
                            className="form-input"
                            style={{ width: '100%', padding: '0.8rem', borderRadius: '0.5rem', background: 'rgba(0,0,0,0.2)', border: '1px solid var(--border-color)', color: 'white' }}
                        />
                    </div>

                    <button
                        onClick={handleStartInterview}
                        className="btn btn-primary"
                        style={{ padding: '1rem 2rem', fontSize: '1.2rem' }}
                    >
                        Join Interview
                    </button>
                    <div style={{ marginTop: '1rem' }}>
                        <button onClick={() => navigate(-1)} className="btn btn-secondary">Cancel</button>
                    </div>
                </div>
            </div>
        );
    }

    const latestAiMessage = messages.slice().reverse().find(m => m.role === 'ai');

    return (
        <div style={{ height: '100vh', display: 'flex', flexDirection: 'column', overflow: 'hidden', position: 'relative' }}>

            {/* Header - Minimal */}
            <div style={{ padding: '1.5rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', zIndex: 10 }}>
                <h2 className="text-gradient" style={{ margin: 0 }}>QnAi Call</h2>
                <div style={{ display: 'flex', gap: '1rem', alignItems: 'center' }}>
                    <button
                        onClick={confirmEndInterview}
                        className="btn btn-primary"
                        style={{ padding: '0.5rem 1rem', background: 'var(--success-color)' }}
                        disabled={isProcessing}
                    >
                        {isProcessing ? 'Analyzing...' : 'End & Get Report'}
                    </button>
                    <button onClick={() => { stopSpeaking(); navigate('/'); }} className="btn btn-secondary" style={{ padding: '0.5rem 1rem' }}>Exit</button>
                </div>
            </div>

            <Modal
                isOpen={showEndModal}
                title="End Interview"
                message="Are you sure you want to end the interview and generate your report?"
                onConfirm={handleEndInterview}
                onCancel={() => setShowEndModal(false)}
                confirmText="End & View Report"
                type="success"
            />

            {/* Main Visualizer Area */}
            <div style={{
                flex: 1,
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                position: 'relative'
            }}>

                {/* AI Avatar Circle */}
                <div style={{
                    width: '200px',
                    height: '200px',
                    borderRadius: '50%',
                    background: 'linear-gradient(135deg, #60a5fa, #a78bfa)',
                    boxShadow: aiSpeaking ? '0 0 60px 20px rgba(167, 139, 250, 0.4)' : '0 0 30px rgba(96, 165, 250, 0.2)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    transition: 'all 0.3s ease',
                    transform: aiSpeaking ? 'scale(1.1)' : 'scale(1)',
                    animation: aiSpeaking ? 'pulse-ring 2s infinite' : 'none'
                }}>
                    <div style={{
                        width: '180px',
                        height: '180px',
                        borderRadius: '50%',
                        background: '#0f172a',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center'
                    }}>
                        {aiSpeaking ? (
                            <div style={{ display: 'flex', gap: '5px', alignItems: 'center' }}>
                                <div style={{ width: '8px', height: '40px', background: 'white', animation: 'float 0.5s infinite' }}></div>
                                <div style={{ width: '8px', height: '60px', background: 'white', animation: 'float 0.5s infinite 0.1s' }}></div>
                                <div style={{ width: '8px', height: '40px', background: 'white', animation: 'float 0.5s infinite 0.2s' }}></div>
                            </div>
                        ) : (
                            <span style={{ fontSize: '4rem' }}>🤖</span>
                        )}
                    </div>
                </div>

                {/* Status Text */}
                <div style={{ marginTop: '2rem', textAlign: 'center', minHeight: '80px', width: '100%', padding: '0 2rem' }}>
                    <h3 style={{ fontSize: '1.5rem', fontWeight: '400', color: 'var(--text-secondary)' }}>
                        {aiSpeaking ? 'AI is speaking...' :
                            isProcessing ? 'Thinking...' :
                                isRecording ? 'Listening... Tap stop when done' : 'Tap mic to answer or ask a clarifying question'}
                    </h3>

                    {latestAiMessage && !isProcessing && !isRecording && (
                        <div style={{
                            maxWidth: '700px',
                            margin: '1rem auto 0',
                            opacity: 0.9,
                            padding: '1.5rem',
                            lineHeight: '1.6',
                            background: 'rgba(0,0,0,0.3)',
                            borderRadius: '1rem',
                            backdropFilter: 'blur(10px)',
                            border: '1px solid var(--glass-border)',
                            maxHeight: '200px',
                            overflowY: 'auto'
                        }}>
                            <ReactMarkdown>{latestAiMessage.content}</ReactMarkdown>
                        </div>
                    )}
                </div>

            </div>

            {/* Controls - Bottom */}
            <div style={{ padding: '3rem', display: 'flex', justifyContent: 'center' }}>
                <button
                    onClick={isRecording ? stopRecording : startRecording}
                    disabled={isProcessing}
                    style={{
                        width: '80px',
                        height: '80px',
                        borderRadius: '50%',
                        background: isRecording ? 'var(--error-color)' : 'var(--accent-color)',
                        color: 'white',
                        fontSize: '2rem',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        boxShadow: '0 4px 20px rgba(0,0,0,0.3)',
                        transition: 'all 0.2s'
                    }}
                >
                    {isRecording ? '■' : '🎤'}
                </button>
            </div>

        </div>
    );
};

export default Interview;
