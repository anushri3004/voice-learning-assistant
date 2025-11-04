// public/voicebot-client.js
// Replacement client with conversation flow control:
//  - recording cooldown / debounce
//  - retryCount per question with hint/new-question behavior
//  - automatically request next question after correct answer via nextQuestionOnly flag
//  - still uses Save as user gesture to unlock audio

(() => {
  const $ = id => document.getElementById(id);

  // Updated selectors to match new index.html
  const charPirateBtn = $('char-pirate');
  const charSquirrelBtn = $('char-squirrel');
  const childNameInput = $('childName');
  const saveBtn = $('saveName');
  const statusEl = $('status');
  const questionEl = $('question');
  const feedbackEl = $('feedback');
  const recordBtn = $('recordBtn');
  const audioPlayer = $('player');
  const devConsole = $('devConsole');

  let thumbEl = document.createElement('div');
  thumbEl.id = 'characterThumb';
  thumbEl.style.display = 'inline-block';
  thumbEl.style.marginLeft = '12px';
  thumbEl.style.verticalAlign = 'middle';

  // default to new characters
  let selectedCharacter = 'pirateparrot';
  let selectedSubject = 'math';
  let currentQuestionPlain = '';
  let mediaRecorder = null;
  let recordedChunks = [];
  let audioCtx = null;
  let recordStartTime = 0;
  let lastTranscript = '';

  // flow control
  let responseCooldown = false;   // prevents immediate subsequent recordings being processed
  const COOLDOWN_MS = 1400;       // time after a response during which recordings are ignored
  const MIN_TRANSCRIPT_WORDS = 1; // minimal words to consider transcript meaningful
  const MAX_RETRY_PER_QUESTION = 3;

  // new: minimum recorded audio length in ms to consider (avoids tiny noise clips)
  const MIN_RECORD_MS = 450;

  // retry tracking by questionPlain
  const retryCounts = {}; // { questionPlain: number }

  // Character metadata - update image paths to match your project
  const CHAR = {
    pirateparrot: { label: 'PirateParrot', image: '/images/pirateparrot.png', emoji: '🦜' },
    sunnysquirrel: { label: 'SunnySquirrel', image: '/images/sunnysquirrel.png', emoji: '🐿️' }
  };

  function log(text, asError=false) {
    const ts = new Date().toLocaleTimeString();
    const line = `${ts} - ${text}`;
    console[asError ? 'error' : 'log'](line);
    if (devConsole) {
      devConsole.hidden = false;
      devConsole.textContent = (devConsole.textContent ? devConsole.textContent + '\n' : '') + line;
      devConsole.scrollTop = devConsole.scrollHeight;
    }
  }

  function setStatus(text) { if (statusEl) statusEl.textContent = text || ''; }
  function setQuestion(text) { if (questionEl) questionEl.textContent = text || ''; }
  function setFeedback(text) { if (feedbackEl) feedbackEl.textContent = text || ''; }

  function setSelectedCharacter(key) {
    selectedCharacter = key;
    if (charPirateBtn) charPirateBtn.classList.toggle('selected', key === 'pirateparrot');
    if (charSquirrelBtn) charSquirrelBtn.classList.toggle('selected', key === 'sunnysquirrel');
  }

  async function unlockAudioOnGesture() {
    if (!audioCtx) {
      try { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); } catch(e) { audioCtx = null; log('No AudioContext: '+(e?.message||e), true); }
    }
    if (audioCtx && audioCtx.state === 'suspended') {
      try { await audioCtx.resume(); log('AudioContext resumed (user gesture)'); } catch(e){ log('Audio resume failed:'+(e?.message||e), true); }
    }
    try {
      if (!audioPlayer.src) {
        // small attempt to unlock audio element
        audioPlayer.play().then(()=>{ audioPlayer.pause(); audioPlayer.src=''; log('Audio element play succeeded (unlock).'); })
          .catch(err => { log('Audio element play rejected (expected): '+(err?.message||err), true); });
      }
    } catch(e){ log('Unlock audio err: '+(e?.message||e), true); }
  }

 async function playBase64Audio(base64, mime='audio/mpeg') {
  if (!base64) { log('No audio to play', true); return; }
  try {
    // prevent recording during playback
    disableRecordingDuringPlayback(true);
    
    // Load audio
    audioPlayer.src = `data:${mime};base64,${base64}`;
    audioPlayer.hidden = false;
    audioPlayer.load(); // Force reload
    
    // Try to play with better error handling
    const playPromise = audioPlayer.play();
    
    if (playPromise !== undefined) {
      playPromise
        .then(() => {
          log('Audio started playing successfully.');
        })
        .catch(error => {
          log('Audio play blocked by Chrome. Error: ' + error.message, true);
          setStatus('⚠️ Audio blocked. Click anywhere on the page first, then try again.');
          // Try to play again after a short delay
          setTimeout(() => {
            audioPlayer.play().catch(e => {
              log('Second play attempt failed: ' + e.message, true);
            });
          }, 500);
        });
    }
    
    // Wait for audio to finish
    await new Promise((resolve) => {
      function onEnd(){ 
        audioPlayer.removeEventListener('ended', onEnd); 
        log('Audio finished playing.');
        resolve(); 
      }
      audioPlayer.addEventListener('ended', onEnd);
    });
  } catch (err) {
    log('Audio play error: '+(err?.message||err), true);
    setStatus('⚠️ Audio error. Try clicking "Save & Enable Audio" again.');
  } finally {
    disableRecordingDuringPlayback(false);
  }
}
      
  function disableRecordingDuringPlayback(disable) {
    if (recordBtn) {
      recordBtn.disabled = disable;
      recordBtn.style.opacity = disable ? '0.6' : '1';
    }
  }

  async function uploadTranscription(blob, recordedMs) {
    const fd = new FormData();
    // server expects field named "audio" (our multer was updated to accept 'audio' or 'file')
    fd.append('audio', blob, 'rec.webm');
    try {
      setStatus('Uploading audio for transcription...');
      const resp = await fetch('/api/transcribe', { method: 'POST', body: fd });
      if (!resp.ok) {
        const txt = await resp.text();
        log('/api/transcribe failed: ' + resp.status + ' ' + txt, true);
        setStatus('Transcription upload failed: ' + resp.status);
        return null;
      }
      const data = await resp.json();
      log('Transcription success: ' + JSON.stringify(data).slice(0,200));
      return data.transcript || '';
    } catch (err) {
      log('Transcription upload error: ' + (err?.message || err), true);
      setStatus('Transcription upload error');
      return null;
    }
  }

  async function fetchRespond(transcript, lastQuestionPlain, opts={}) {
    try {
      setStatus('Contacting bot for a reply...');
      // prefer window.voicebot overrides if UI script set them
      const childName = (window.voicebot && window.voicebot.childName) || (childNameInput.value || '').trim() || 'Friend';
      const character = (window.voicebot && window.voicebot.character) || selectedCharacter || 'pirateparrot';
      const subject = (window.voicebot && window.voicebot.subject) || selectedSubject || 'math';
      const payload = {
        transcript: transcript || '',
        character,
        childName,
        subject,
        lastQuestion: lastQuestionPlain || '',
        nextQuestionOnly: !!opts.nextQuestionOnly,
        requestHint: !!opts.requestHint
      };
      log('[client] Sending /api/respond ' + JSON.stringify(payload).slice(0,300));
      const r = await fetch('/api/respond', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!r.ok) {
        const txt = await r.text();
        log('/api/respond failed: ' + r.status + ' ' + txt, true);
        setStatus('Bot response failed: ' + r.status);
        return null;
      }
      const data = await r.json();
      log(' /api/respond returned: ' + JSON.stringify(data).slice(0,500));
      return data;
    } catch (err) {
      log('/api/respond error: ' + (err?.message || err), true);
      setStatus('Bot response error');
      return null;
    }
  }

  async function fetchTTSAndPlay(textToSpeak) {
    if (!textToSpeak) return false;
    try {
      setStatus('Generating speech...');
      const r = await fetch('/api/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: textToSpeak, character: selectedCharacter })
      });
      if (!r.ok) {
        const txt = await r.text();
        log('/api/tts failed: ' + r.status + ' ' + txt, true);
        setStatus('TTS failed: ' + r.status);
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
    } catch (err) {
      log('/api/tts error: ' + (err?.message || err), true);
      setStatus('TTS error');
      return false;
    }
  }

  // Handles /api/respond payloads and the conversational flow
  async function handleTranscribedText(transcript) {
    if (!transcript || !transcript.trim()) {
      setStatus('No speech detected.');
      return;
    }
    lastTranscript = transcript;
    setStatus('You said: ' + transcript);
    log('You said: ' + transcript);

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
      setFeedback(respondData.greeting || '');
      setQuestion(respondData.question || '');
      currentQuestionPlain = respondData.questionPlain || respondData.question || '';
      retryCounts[currentQuestionPlain || '__new'] = 0;

      // speak greeting+question serially
      if (respondData.greeting) await fetchTTSAndPlay(respondData.greeting);
      await new Promise(r => setTimeout(r, 250));
      if (respondData.question) await fetchTTSAndPlay(respondData.question);
      engageCooldown();
      return;
    }

    // textual reply or evaluation
    if (respondData.text) {
      setFeedback(respondData.text);
      setStatus('Bot replied.');

      // server might request next question
      if (respondData.isQuestion && respondData.question) {
        currentQuestionPlain = respondData.question;
        retryCounts[currentQuestionPlain] = 0;
      }

      // if evaluation includes correctness
      if (respondData.correct === true) {
        // bot praises, then automatically request next question only
        await fetchTTSAndPlay(respondData.text);
        retryCounts[qKey] = 0;

        // request next question only
        const next = await fetchRespond('', '', { nextQuestionOnly: true });
        if (next && (next.question || next.questionPlain)) {
          currentQuestionPlain = next.questionPlain || next.question || '';
          setFeedback(next.greeting || '');
          setQuestion(next.question || '');
          // speak just the next question
          if (next.question) await fetchTTSAndPlay(next.question);
        } else if (next && next.isGreeting) {
          // fallback if server returned greeting unexpectedly
          currentQuestionPlain = next.questionPlain || next.question || '';
          setFeedback(next.greeting || '');
          setQuestion(next.question || '');
          if (next.greeting) await fetchTTSAndPlay(next.greeting);
          if (next.question) await fetchTTSAndPlay(next.question);
        }
        engageCooldown();
        return;
      }

      // incorrect or non-numeric reply: increment retry and decide hint/next behavior
      retryCounts[qKey] = (retryCounts[qKey] || 0) + 1;

      if (retryCounts[qKey] >= MAX_RETRY_PER_QUESTION) {
        log(`Max retries reached for question: "${qKey}". Asking for hint / next question.`);
        // ask for hint first
        const hintResp = await fetchRespond('', currentQuestionPlain, { requestHint: true });
        if (hintResp && hintResp.text) {
          setFeedback(hintResp.text);
          await fetchTTSAndPlay(hintResp.text);
        } else {
          // fallback: next question
          const next = await fetchRespond('', '', { nextQuestionOnly: true });
          if (next && (next.question || next.questionPlain)) {
            currentQuestionPlain = next.questionPlain || next.question || '';
            setQuestion(next.question || '');
            await fetchTTSAndPlay(next.question || '');
          }
        }
        retryCounts[qKey] = 0;
        engageCooldown();
        return;
      }

      // normal incorrect reply: read the reply, let child try again
      await fetchTTSAndPlay(respondData.text);
      engageCooldown();
      return;
    }

    setStatus('Bot returned unexpected response.');
    log('Unexpected respond payload: ' + JSON.stringify(respondData).slice(0,500), true);
  }

  function engageCooldown() {
    responseCooldown = true;
    setTimeout(() => { responseCooldown = false; log('Cooldown ended.'); }, COOLDOWN_MS);
  }

  async function setupMicrophone() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      log('Microphone ready.');
      audioCtx = audioCtx || (window.AudioContext ? new AudioContext() : null);

      const options = { mimeType: 'audio/webm' };
      recordedChunks = [];
      mediaRecorder = new MediaRecorder(stream, options);

      mediaRecorder.ondataavailable = e => {
        if (e.data && e.data.size > 0) recordedChunks.push(e.data);
      };
      mediaRecorder.onstart = () => {
        recordStartTime = Date.now();
        setStatus('Recording started');
        log('Recording started');
      };
      mediaRecorder.onstop = async () => {
        const recordedMs = Date.now() - recordStartTime;
        setStatus('Recording stopped, uploading...');
        log('Recording stopped (ms=' + recordedMs + '), uploading...');
        const blob = new Blob(recordedChunks, { type: recordedChunks[0]?.type || 'audio/webm' });
        recordedChunks = [];

        // ignore if too short
        if (recordedMs < MIN_RECORD_MS) {
          log('Recording too short (' + recordedMs + ' ms) — ignoring.', true);
          return;
        }

        if (responseCooldown) {
          log('Ignoring upload because cooldown active.');
          return;
        }

        const transcript = await uploadTranscription(blob, recordedMs);
        if (transcript === null) {
          log('Transcription failed.', true);
          return;
        }

        // Basic filter: ignore ultra-short transcripts (likely noise)
        const meaningfulWords = transcript.trim().split(/\s+/).filter(Boolean);
        if (meaningfulWords.length < MIN_TRANSCRIPT_WORDS) {
          log('Transcript too short/empty, ignoring: "' + transcript + '"');
          return;
        }

        await handleTranscribedText(transcript);
      };
      log('Microphone setup done.');
    } catch (err) {
      log('getUserMedia failed: ' + (err?.message || err), true);
      setStatus('Microphone permission required. Click Save and allow microphone.');
    }
  }

  function wireUI() {
    if (charPirateBtn) charPirateBtn.addEventListener('click', () => { setSelectedCharacter('pirateparrot'); });
    if (charSquirrelBtn) charSquirrelBtn.addEventListener('click', () => { setSelectedCharacter('sunnysquirrel'); });

    saveBtn?.addEventListener('click', async (ev) => {
      ev.preventDefault();
      const name = (childNameInput.value || '').trim();
      if (!name) {
        setStatus('Please enter a child name before saving.');
        return;
      }
      // Update from window.voicebot if available (set by UI script)
      if (window.voicebot && window.voicebot.subject) {
        selectedSubject = window.voicebot.subject;
      }
      if (window.voicebot && window.voicebot.character) {
        selectedCharacter = window.voicebot.character;
      }
      const charMeta = CHAR[selectedCharacter] || CHAR.pirateparrot;
      thumbEl.innerHTML = '';
      const img = new Image();
      img.onload = () => {
        img.style.width = '36px';
        img.style.height = '36px';
        img.style.objectFit = 'cover';
        img.style.borderRadius = '6px';
        thumbEl.appendChild(img);
      };
      img.onerror = () => {
        thumbEl.textContent = `${charMeta.emoji} ${charMeta.label}`;
        thumbEl.style.fontSize = '16px';
      };
      img.src = charMeta.image || '';
      if (!childNameInput.nextElementSibling || childNameInput.nextElementSibling.id !== 'characterThumb') {
        childNameInput.parentNode.insertBefore(thumbEl, childNameInput.nextSibling);
      }

      await unlockAudioOnGesture();
      setStatus(`${charMeta.label} is thinking...`);
      setSelectedCharacter(selectedCharacter);
      log(`Saved childName="${name}", character="${selectedCharacter}", subject="${selectedSubject}"`);

      await setupMicrophone();

      // trigger initial greeting/question (server will return greeting+question)
      const greetData = await fetchRespond('', '');
      if (!greetData) return;
      if (greetData.isGreeting) {
        setFeedback(greetData.greeting || '');
        setQuestion(greetData.question || '');
        currentQuestionPlain = greetData.questionPlain || greetData.question || '';
        retryCounts[currentQuestionPlain || '__new'] = 0;
        if (greetData.greeting) await fetchTTSAndPlay(greetData.greeting || '');
        await new Promise(r => setTimeout(r, 250));
        if (greetData.question) await fetchTTSAndPlay(greetData.question || '');
        engageCooldown();
      } else if (greetData.text) {
        setFeedback(greetData.text);
        await fetchTTSAndPlay(greetData.text);
        engageCooldown();
      } else {
        log('Unexpected greeting payload', true);
      }
    });

    // start/stop recording (press-hold)
    let startRecord = () => {
      if (!mediaRecorder) {
        log('Cannot start recording: mediaRecorder not ready', true);
        setStatus('Microphone not ready — click Save to grant permission.');
        return;
      }
      if (mediaRecorder.state === 'recording') return;
      try {
        recordedChunks = [];
        mediaRecorder.start();
      } catch (e) {
        log('MediaRecorder.start error: '+(e?.message||e), true);
      }
    };
    let stopRecord = () => {
      try {
        if (mediaRecorder && mediaRecorder.state === 'recording') mediaRecorder.stop();
      } catch (e) {
        log('MediaRecorder.stop error: '+(e?.message||e), true);
      }
    };

    // mouse events
    recordBtn.addEventListener('mousedown', (e) => { e.preventDefault(); startRecord(); });
    recordBtn.addEventListener('mouseup', (e) => { e.preventDefault(); stopRecord(); });
    recordBtn.addEventListener('mouseleave', () => { stopRecord(); });

    // touch events
    recordBtn.addEventListener('touchstart', (e) => { e.preventDefault(); startRecord(); });
    recordBtn.addEventListener('touchend', (e) => { e.preventDefault(); stopRecord(); });

    audioPlayer.addEventListener('play', () => { log('Audio element play event Audio started playing.'); });
    audioPlayer.addEventListener('error', (evt) => { log('Audio element play error: ' + JSON.stringify(evt), true); });
  }

  function init() {
    const styleId = 'voicebot-client-style';
    if (!document.getElementById(styleId)) {
      const s = document.createElement('style');
      s.id = styleId;
      s.textContent = `
        .character-btn.selected { box-shadow: 0 0 0 4px rgba(100,150,255,0.35); }
        #devConsole { font-family: monospace; white-space: pre-wrap; max-height: 160px; overflow:auto; margin-top: 20px; padding:12px; border-radius:6px; border:1px dashed #ddd; background:#fff; }
        #characterThumb { margin-left: 8px; }
      `;
      document.head.appendChild(s);
    }

    setSelectedCharacter('pirateparrot');
    setStatus('Pick a character and press-hold the big button to speak.');
    setQuestion('');
    setFeedback('');
    if (devConsole) devConsole.hidden = true;

    wireUI();
    log('Client initialized. Microphone will be requested after you click Save (user gesture). Character selected: pirateparrot');
  }

  init();

  // expose public helpers for debugging/integration
  window.__voicebot_client = { playBase64Audio, fetchRespond, fetchTTSAndPlay, uploadTranscription };
  // also support the UI hook for external UI script
  window.__voicebot_ui = window.__voicebot_ui || { setUI: ({ question, feedback, status, audioBlocked=false } = {}) => {
    if (status != null) setStatus(status);
    if (question != null) setQuestion(question);
    if (feedback != null) setFeedback(feedback);
    if (audioBlocked) setStatus('Audio blocked. Click Save & Enable Audio and allow microphone/audio in the browser to fix this.');
  }};
})();
