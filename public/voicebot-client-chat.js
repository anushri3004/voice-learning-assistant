// public/voicebot-client-chat.js
// Updated client for chat-based UI
// Integrates with the new __voicebot_ui helper functions

(() => {
  const $ = id => document.getElementById(id);

  const recordBtn = $('recordBtn');
  const audioPlayer = $('player');
  const devConsole = $('devConsole');

  let selectedCharacter = 'pirateparrot';
  let selectedSubject = 'math';
  let childName = '';
  let currentQuestionPlain = '';
  let mediaRecorder = null;
  let recordedChunks = [];
  let audioCtx = null;
  let recordStartTime = 0;
  let lastTranscript = '';

  // flow control
  let responseCooldown = false;
  const COOLDOWN_MS = 1400;
  const MIN_RECORD_MS = 450;

  // retry tracking by questionPlain
  const retryCounts = {};
  const MAX_RETRY_PER_QUESTION = 3;

  // TTS streaming mode (can be disabled if it fails)
  let streamingEnabled = true;

  // UI helper functions
  const ui = () => window.__voicebot_ui || {};

  function log(text, asError=false) {
    const ts = new Date().toLocaleTimeString();
    const line = `${ts} - ${text}`;
    console[asError ? 'error' : 'log'](line);
    // Dev console removed - logs only go to browser console (F12)
  }

  async function unlockAudioOnGesture() {
    if (!audioCtx) {
      try {
        audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      } catch(e) {
        audioCtx = null;
        log('No AudioContext: '+(e?.message||e), true);
      }
    }
    if (audioCtx && audioCtx.state === 'suspended') {
      try {
        await audioCtx.resume();
        log('AudioContext resumed');
      } catch(e){
        log('Audio resume failed:'+(e?.message||e), true);
      }
    }
  }

  async function playBase64Audio(base64, mime='audio/mpeg') {
    if (!base64) {
      log('No audio to play', true);
      return;
    }
    try {
      const blob = base64ToBlob(base64, mime);
      const url = URL.createObjectURL(blob);
      audioPlayer.src = url;

      await audioPlayer.play();

      return new Promise((resolve) => {
        audioPlayer.onended = () => {
          URL.revokeObjectURL(url);
          audioPlayer.src = '';
          resolve();
        };
      });
    } catch (err) {
      log('Play audio error: ' + (err?.message || err), true);
    }
  }

  function base64ToBlob(base64, mime) {
    const byteCharacters = atob(base64);
    const byteNumbers = new Array(byteCharacters.length);
    for (let i = 0; i < byteCharacters.length; i++) {
      byteNumbers[i] = byteCharacters.charCodeAt(i);
    }
    const byteArray = new Uint8Array(byteNumbers);
    return new Blob([byteArray], { type: mime });
  }

  function engageCooldown() {
    responseCooldown = true;
    setTimeout(() => { responseCooldown = false; }, COOLDOWN_MS);
  }

  async function fetchTranscribe(audioBlob) {
    try {
      ui().setStatus?.('🎤 Transcribing...');
      const fd = new FormData();
      fd.append('audio', audioBlob, 'recording.webm');

      const r = await fetch('/api/transcribe', { method: 'POST', body: fd });
      if (!r.ok) {
        const txt = await r.text();
        log('/api/transcribe failed: ' + r.status + ' ' + txt, true);
        ui().setStatus?.('❌ Transcription failed');
        return null;
      }
      const data = await r.json();
      log('/api/transcribe returned: ' + JSON.stringify(data));
      return data.transcript || '';
    } catch (err) {
      log('/api/transcribe error: ' + (err?.message || err), true);
      ui().setStatus?.('❌ Transcription error');
      return null;
    }
  }

  async function fetchRespond(transcript, lastQuestion = '', opts = {}) {
    try {
      ui().setStatus?.('💬 Getting response...');
      const payload = {
        transcript,
        character: selectedCharacter,
        childName: childName,
        lastQuestion: lastQuestion,
        subject: selectedSubject,
        ...opts
      };

      const r = await fetch('/api/respond', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      if (!r.ok) {
        const txt = await r.text();
        log('/api/respond failed: ' + r.status + ' ' + txt, true);
        ui().setStatus?.('❌ Response failed');
        return null;
      }

      const data = await r.json();
      log('/api/respond returned: ' + JSON.stringify(data).slice(0,500));
      return data;
    } catch (err) {
      log('/api/respond error: ' + (err?.message || err), true);
      ui().setStatus?.('❌ Response error');
      return null;
    }
  }

  async function fetchTTSAndPlay(textToSpeak, useStreaming = null) {
    if (!textToSpeak) return false;

    // Use global streaming preference if not explicitly specified
    if (useStreaming === null) {
      useStreaming = streamingEnabled;
    }

    try {
      ui().setStatus?.('🔊 Speaking...');

      if (useStreaming && streamingEnabled) {
        // Streaming mode - audio starts playing faster
        const r = await fetch('/api/tts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: textToSpeak,
            character: selectedCharacter,
            stream: true
          })
        });

        if (!r.ok) {
          const txt = await r.text();
          log('/api/tts streaming failed: ' + r.status + ' ' + txt, true);
          ui().setStatus?.('❌ TTS failed');
          return false;
        }

        // Get the audio stream with proper MIME type
        const blob = await r.blob();
        // Ensure the blob has the correct MIME type for audio/mpeg
        const audioBlob = new Blob([blob], { type: 'audio/mpeg' });
        const url = URL.createObjectURL(audioBlob);

        audioPlayer.src = url;

        try {
          await audioPlayer.play();
          log('Audio playing (streaming mode)');
        } catch (playErr) {
          log('Streaming audio play failed, falling back to non-streaming: ' + (playErr?.message || playErr), true);
          URL.revokeObjectURL(url);
          audioPlayer.src = '';

          // Disable streaming for future requests and retry with non-streaming
          streamingEnabled = false;
          return await fetchTTSAndPlay(textToSpeak, false);
        }

        return new Promise((resolve) => {
          audioPlayer.onended = () => {
            URL.revokeObjectURL(url);
            audioPlayer.src = '';
            log('Audio playback completed');
            resolve(true);
          };
          audioPlayer.onerror = (err) => {
            URL.revokeObjectURL(url);
            audioPlayer.src = '';
            log('Audio playback error: ' + (err?.message || err), true);
            resolve(false);
          };
        });
      } else {
        // Non-streaming mode (legacy)
        const r = await fetch('/api/tts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: textToSpeak, character: selectedCharacter, stream: false })
        });

        if (!r.ok) {
          const txt = await r.text();
          log('/api/tts failed: ' + r.status + ' ' + txt, true);
          ui().setStatus?.('❌ TTS failed');
          return false;
        }

        const data = await r.json();
        if (data && data.audio) {
          await playBase64Audio(data.audio, data.mime || 'audio/mpeg');
          return true;
        } else {
          log('/api/tts returned no audio', true);
          return false;
        }
      }
    } catch (err) {
      log('/api/tts error: ' + (err?.message || err), true);
      ui().setStatus?.('❌ TTS error');
      return false;
    }
  }

  async function handleTranscribedText(transcript) {
    if (!transcript || !transcript.trim()) {
      ui().setStatus?.('⚠️ No speech detected');
      return;
    }

    lastTranscript = transcript;
    log('User said: ' + transcript);

    // Add user message to chat
    ui().addMessage?.(transcript, 'user');

    if (responseCooldown) {
      log('Response ignored due to cooldown.');
      return;
    }

    const qKey = currentQuestionPlain || '__new';
    if (!(qKey in retryCounts)) retryCounts[qKey] = 0;

    // send to server
    const respondData = await fetchRespond(transcript, currentQuestionPlain);
    if (!respondData) return;

    // greeting round
    if (respondData.isGreeting) {
      if (respondData.greeting) {
        ui().addMessage?.(respondData.greeting, 'assistant');
      }
      if (respondData.question) {
        ui().addMessage?.(respondData.question, 'assistant');
        ui().setQuestion?.(respondData.question);
      }
      currentQuestionPlain = respondData.questionPlain || respondData.question || '';
      retryCounts[currentQuestionPlain || '__new'] = 0;

      // speak greeting+question serially
      if (respondData.greeting) await fetchTTSAndPlay(respondData.greeting);
      await new Promise(r => setTimeout(r, 250));
      if (respondData.question) await fetchTTSAndPlay(respondData.question);
      engageCooldown();
      ui().setStatus?.('✅ Ready! Hold button to answer.');
      return;
    }

    // textual reply or evaluation
    if (respondData.text) {
      const correct = respondData.correct;
      ui().addMessage?.(respondData.text, 'assistant', correct);

      // server might request next question
      if (respondData.isQuestion && respondData.question) {
        currentQuestionPlain = respondData.question;
        ui().setQuestion?.(respondData.question);
        retryCounts[currentQuestionPlain] = 0;
      }

      // if evaluation includes correctness
      if (respondData.correct === true) {
        // bot praises, then automatically ask next question
        await fetchTTSAndPlay(respondData.text);
        retryCounts[qKey] = 0;

        // Small delay before next question
        await new Promise(r => setTimeout(r, 800));

        // Check if next question is already in the response
        if (respondData.isQuestion && respondData.question) {
          // Next question already provided by server
          ui().addMessage?.(respondData.question, 'assistant');
          ui().setQuestion?.(respondData.question);
          currentQuestionPlain = respondData.questionPlain || respondData.question || '';
          retryCounts[currentQuestionPlain] = 0;
          await fetchTTSAndPlay(respondData.question);
        } else {
          // Fetch next question separately (fallback)
          const next = await fetchRespond('', currentQuestionPlain);
          if (next && next.question) {
            ui().addMessage?.(next.question, 'assistant');
            ui().setQuestion?.(next.question);
            currentQuestionPlain = next.questionPlain || next.question || '';
            retryCounts[currentQuestionPlain] = 0;
            await fetchTTSAndPlay(next.question);
          }
        }
        engageCooldown();
        ui().setStatus?.('✅ Ready! Hold button to answer.');
        return;
      }

      if (respondData.correct === false) {
        retryCounts[qKey] = (retryCounts[qKey] || 0) + 1;
        await fetchTTSAndPlay(respondData.text);

        if (retryCounts[qKey] >= MAX_RETRY_PER_QUESTION) {
          log(`Max retries reached for: ${qKey}`);
          // Request hint or new question
          const hint = await fetchRespond('hint', currentQuestionPlain, { requestHint: true });
          if (hint && hint.text) {
            ui().addMessage?.(hint.text, 'assistant');
            await fetchTTSAndPlay(hint.text);
          }
          retryCounts[qKey] = 0;
        }
        engageCooldown();
        ui().setStatus?.('✅ Try again! Hold button to answer.');
        return;
      }

      // neutral response (no correctness evaluation)
      await fetchTTSAndPlay(respondData.text);
      engageCooldown();
      ui().setStatus?.('✅ Ready! Hold button to speak.');
      return;
    }

    // fallback
    ui().setStatus?.('✅ Ready! Hold button to speak.');
  }

  async function startRecording() {
    if (!childName) {
      ui().setStatus?.('⚠️ Please enter name and click Start first');
      return;
    }

    try {
      await unlockAudioOnGesture();
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });

      recordedChunks = [];
      recordStartTime = Date.now();

      mediaRecorder = new MediaRecorder(stream, { mimeType: 'audio/webm' });

      mediaRecorder.ondataavailable = (e) => {
        if (e.data.size > 0) recordedChunks.push(e.data);
      };

      mediaRecorder.onstop = async () => {
        stream.getTracks().forEach(t => t.stop());

        const elapsed = Date.now() - recordStartTime;
        if (elapsed < MIN_RECORD_MS) {
          log(`Recording too short (${elapsed}ms), ignoring.`);
          ui().setStatus?.('⚠️ Recording too short, try again');
          return;
        }

        if (recordedChunks.length === 0) {
          log('No audio data recorded');
          ui().setStatus?.('⚠️ No audio recorded');
          return;
        }

        const blob = new Blob(recordedChunks, { type: 'audio/webm' });
        log(`Recording stopped. Size: ${blob.size} bytes, duration: ${elapsed}ms`);

        const transcript = await fetchTranscribe(blob);
        if (transcript) {
          await handleTranscribedText(transcript);
        }
      };

      mediaRecorder.start();
      ui().setRecording?.(true);
      ui().setStatus?.('🎤 Recording... Release to send');
      log('Recording started');
    } catch (err) {
      log('Recording start failed: ' + (err?.message || err), true);
      ui().setStatus?.('❌ Could not start recording');
    }
  }

  function stopRecording() {
    if (mediaRecorder && mediaRecorder.state !== 'inactive') {
      mediaRecorder.stop();
      ui().setRecording?.(false);
      log('Recording stopped by user');
    }
  }

  // Event listeners
  if (recordBtn) {
    recordBtn.addEventListener('mousedown', startRecording);
    recordBtn.addEventListener('mouseup', stopRecording);
    recordBtn.addEventListener('mouseleave', stopRecording);

    recordBtn.addEventListener('touchstart', (e) => {
      e.preventDefault();
      startRecording();
    });
    recordBtn.addEventListener('touchend', (e) => {
      e.preventDefault();
      stopRecording();
    });
  }

  // Listen for voicebot-ready event from UI
  window.addEventListener('voicebot-ready', async (event) => {
    const { childName: name, character, subject } = event.detail;
    childName = name;
    selectedCharacter = character;
    selectedSubject = subject;

    log(`Starting session: ${name}, ${character}, ${subject}`);

    // Request initial greeting + question
    const initial = await fetchRespond('', '');
    if (initial) {
      if (initial.isGreeting && initial.greeting) {
        ui().addMessage?.(initial.greeting, 'assistant');
        await fetchTTSAndPlay(initial.greeting);
        await new Promise(r => setTimeout(r, 300));
      }
      if (initial.question) {
        ui().addMessage?.(initial.question, 'assistant');
        ui().setQuestion?.(initial.question);
        currentQuestionPlain = initial.questionPlain || initial.question || '';
        await fetchTTSAndPlay(initial.question);
      }
    }
    ui().setStatus?.('✅ Ready! Hold button to answer.');
    engageCooldown();
  });

  log('Voice Learning Client loaded. Waiting for start...');
})();
