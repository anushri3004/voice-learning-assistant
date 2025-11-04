// server/voicebot-server.js (complete file)
// Full server implementing:
//  - POST /api/transcribe  (audio blob -> Whisper transcript)
//  - POST /api/respond     (greeting/question generation & answer evaluation)
//  - POST /api/tts         (text -> TTS audio base64)
// Uses CommonJS, dotenv, multer, and official OpenAI Node SDK.

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const express = require('express');
const multer = require('multer');
const OpenAI = require('openai');
const { RAGSystem } = require('./rag-system');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));

const PORT = process.env.PORT || 3000;
const OPENAI_KEY = process.env.OPENAI_API_KEY || '';
const client = new OpenAI({ apiKey: OPENAI_KEY });

// Initialize RAG System
let ragSystem = null;
(async () => {
  try {
    ragSystem = new RAGSystem(OPENAI_KEY);
    await ragSystem.initialize();
    console.log('[server] RAG system ready');
  } catch (error) {
    console.error('[server] RAG initialization failed:', error.message);
    console.warn('[server] Continuing without RAG features');
  }
})();

// Track asked questions per session to avoid repetition
// Key: sessionId (childName_subject), Value: Set of questionPlain strings
const askedQuestions = new Map();

function getSessionKey(childName, subject) {
  return `${childName}_${subject}`.toLowerCase();
}

function hasAskedQuestion(childName, subject, questionPlain) {
  const key = getSessionKey(childName, subject);
  if (!askedQuestions.has(key)) return false;
  return askedQuestions.get(key).has(questionPlain);
}

function markQuestionAsAsked(childName, subject, questionPlain) {
  const key = getSessionKey(childName, subject);
  if (!askedQuestions.has(key)) {
    askedQuestions.set(key, new Set());
  }
  askedQuestions.get(key).add(questionPlain);
  console.log(`[server] Marked question as asked for ${key}: "${questionPlain}"`);
}

function clearSessionQuestions(childName, subject) {
  const key = getSessionKey(childName, subject);
  askedQuestions.delete(key);
  console.log(`[server] Cleared questions for session: ${key}`);
}

// --- Multer setup for uploads ---
const uploadDir = path.join(__dirname, '..', 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir);
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => cb(null, Date.now() + '-' + file.originalname)
});
const upload = multer({ storage });

// --- Helpers: parse numbers and questions ---
const NUM_WORDS = {
  'zero':0,'one':1,'two':2,'three':3,'four':4,'five':5,'six':6,'seven':7,'eight':8,'nine':9,'ten':10,
  'eleven':11,'twelve':12,'thirteen':13,'fourteen':14,'fifteen':15,'sixteen':16,'seventeen':17,'eighteen':18,'nineteen':19,'twenty':20
};

function parseIntegerFromText(text){
  if(!text) return null;
  text = text.toLowerCase();
  
  // Check for explicit "zero" or "none" words
  if (/\b(zero|none)\b/.test(text)) return 0;
  
  const m = text.match(/-?\d+/);
  if(m) return parseInt(m[0],10);
  for (const [w,val] of Object.entries(NUM_WORDS)){
    if (new RegExp('\\b'+w+'\\b','i').test(text)) return val;
  }
  return null;
}

// --- parseQuestion: extract operation and numbers from a plain / child-facing question ---
function parseQuestion(question){
  if(!question) return null;
  const q = question.toLowerCase();
  const op = q.includes('plus')||q.includes('+')||q.includes('add') ? '+' :
             (q.includes('minus')||q.includes('-')||q.includes('subtract') ? '-' : null);
  const nums = [];
  for (const m of q.matchAll(/-?\d+/g)) nums.push(parseInt(m[0],10));

  if (nums.length < 2){
    for (const [w,val] of Object.entries(NUM_WORDS)){
      if (new RegExp('\\b'+w+'\\b','i').test(q)) nums.push(val);
      if (nums.length >= 2) break;
    }
  }

  if (nums.length >= 2 && op){
    const a = nums[0], b = nums[1];
    return { a, op, b, expected: op === '+' ? a + b : a - b };
  }

  return null;
}

// --- canonicalQuestionPlainFromChildQuestion ---
function canonicalQuestionPlainFromChildQuestion(childQuestion, questionPlainFallback) {
  if (!childQuestion || typeof childQuestion !== 'string') return questionPlainFallback || null;
  const q = childQuestion.toLowerCase();

  const nums = (q.match(/-?\d+/g) || []).map(n => parseInt(n, 10));

  if (nums.length < 2) {
    for (const [w, val] of Object.entries(NUM_WORDS)) {
      const re = new RegExp('\\b' + w + '\\b', 'i');
      if (re.test(q)) {
        nums.push(val);
        if (nums.length >= 2) break;
      }
    }
  }

  let op = null;
  if (/\b(add|plus|got|got more|get more|arrived|more arrived)\b/.test(q)) op = '+';
  else if (/\b(subtract|minus|gave|gave away|left|lost|take away)\b/.test(q)) op = '-';

  if (nums.length >= 2 && op) {
    return op === '+' ? `What is ${nums[0]} plus ${nums[1]}?` : `What is ${nums[0]} minus ${nums[1]}?`;
  }

  if (nums.length >= 2) {
    return questionPlainFallback || `What is ${nums[0]} plus ${nums[1]}?`;
  }

  return questionPlainFallback || null;
}

// --- Character prompts ---
const systemPrompts = {
  pirateparrot: `You are PirateParrot — a friendly, playful, and patient children's tutor voice for a 5-year-old. Speak in short, simple sentences. Always use the child's name when praising or correcting. You teach math and English. When given an answer, say if it is correct and give encouraging feedback such as 'Well done, NAME!' or 'Almost, NAME — try again!'. Avoid all onomatopoeia, animal sounds, "Arr", "Squawk", "Quack", repeated punctuation, or emojis. Keep replies natural, calm, and under 20 words when possible.`,

  sunnysquirrel: `You are SunnySquirrel — warm, gentle, and encouraging for a 5-year-old. Use short, friendly sentences and always use the child's name for praise/correction. You teach math and English. When the child answers, confirm correctness and provide a helpful hint or praise. Do NOT use onomatopoeia or animal sound words (no 'squawk', 'arr', 'quack', etc.), avoid emojis and unnecessary punctuation. Keep language clear, age-appropriate, and brief (under 20 words when possible).`
};

function mapCharacterKey(character){
  const key = (character||'').toLowerCase();
  if (key.includes('sun') || key.includes('squirrel')) return 'sunnysquirrel';
  if (key.includes('pirate') || key.includes('parrot')) return 'pirateparrot';
  return 'pirateparrot';
}

async function styleReplyWithLLM(base, character, childName, curriculumContext = null){
  const charKey = mapCharacterKey(character);
  let system = systemPrompts[charKey];
  
  if (curriculumContext) {
    system += `\n\nTeaching guidance from FS2 curriculum: ${curriculumContext.slice(0, 300)}`;
  }
  
  try {
    const resp = await client.responses.create({
      model: 'gpt-4o-mini',
      input: [
        { role: 'system', content: system },
        { role: 'user', content: `ChildName: ${childName}\nRewrite this short line in ${charKey} voice (very short, playful): "${base}"` }
      ],
      max_output_tokens: 120
    });
    if (resp.output_text) return resp.output_text.trim();
    if (resp.output && resp.output.length) {
      return resp.output.map(o => (o.content||[]).map(c => c.text||'').join('')).join(' ').trim();
    }
    return base;
  } catch(e){
    console.warn('styleReplyWithLLM error:', e?.message || e);
    return base;
  }
}

async function styleReplyPreserveNumbers(base, character, childName, curriculumContext = null){
  const charKey = mapCharacterKey(character);
  let system = systemPrompts[charKey];
  
  if (curriculumContext) {
    system += `\n\nTeaching guidance: ${curriculumContext.slice(0, 200)}`;
  }
  
  try {
    const resp = await client.responses.create({
      model: 'gpt-4o-mini',
      input: [
        { role: 'system', content: system },
        {
          role: 'user',
          content:
            `ChildName: ${childName}\n` +
            `Rewrite this short line in ${charKey} voice (very short). **MUST PRESERVE ALL NUMBERS EXACTLY AS THEY APPEAR** in digit form (do NOT remove, generalize, or paraphrase numbers). Do not replace digits with words or drop numeric detail. Output must still be a single short question or sentence.\n\n` +
            `"${base}"`
        }
      ],
      max_output_tokens: 140
    });

    if (resp.output_text) return resp.output_text.trim();
    if (resp.output && resp.output.length) {
      return resp.output.map(o => (o.content||[]).map(c => c.text||'').join('')).join(' ').trim();
    }
    return base;
  } catch(e){
    console.warn('styleReplyPreserveNumbers error:', e?.message || e);
    return base;
  }
}

// --- Subject-specific question prompts ---
const SUBJECT_PROMPTS = {
  math: `
You are a playful early-learner teacher for a 5-year-old. Create ONE simple math question (addition or subtraction) using VERY simple language.
- Use interesting objects that 5-year-olds love: fruits (apples, bananas, oranges, strawberries), vegetables (carrots, tomatoes), toys (cars, teddy bears, dolls, blocks), animals (puppies, kittens, ducks, birds), vehicles (cars, trucks, buses, bikes), snacks (cookies, candies, cupcakes), sports items (balls, balloons).
- Vary the objects - don't always use the same item!
- Use SIMPLE, SHORT words a 5-year-old would say: "have", "get", "eat", "give", "left", "more"
- Keep numbers small (0-10).
- For subtraction, ALWAYS make sure the first number is bigger than or equal to the second number (no negative answers).
- Use everyday language: "If you have 3 cars and get 2 more cars, how many cars do you have?"
- Produce three fields in JSON exactly as shown:
  {
    "childQuestion": "A very simple, short question using easy words",
    "questionPlain": "Canonical question using digits, e.g. \\"What is 3 plus 2?\\"",
    "answer": 5
  }
- Keep childQuestion VERY short (under 15 words) and use words a 5-year-old knows.
Return ONLY the JSON object (no extra commentary).
`,
  english: `
You are a playful early-learner teacher for a 5-year-old. Create ONE simple English language question suitable for a 5-year-old.
- Topics: rhyming words, opposites, simple vocabulary, or completing simple sentences.
- Examples: "What rhymes with 'cat'?", "What's the opposite of 'big'?", "What color is the sky?"
- Produce three fields in JSON exactly as shown:
  {
    "childQuestion": "A short child-facing question (use NAME placeholder if helpful)",
    "questionPlain": "The question in simple form",
    "answer": "the correct answer (can be a word or short phrase)"
  }
- Keep childQuestion short and friendly (under 20 words). Use NAME placeholder only if you intend to replace it server-side.
Return ONLY the JSON object (no extra commentary).
`
};

async function generateKidQuestion(character = 'pirateparrot', childName = 'Friend', subject = 'math') {
  const charKey = mapCharacterKey(character);
  let system = systemPrompts[charKey] || systemPrompts.pirateparrot;
  const subjectPrompt = SUBJECT_PROMPTS[subject] || SUBJECT_PROMPTS.math;

  // Get RAG context based on subject
  if (ragSystem && ragSystem.isInitialized) {
    try {
      const ragQuery = subject === 'math'
        ? 'FS2 mathematics addition subtraction activities for 5 year olds'
        : 'FS2 English language vocabulary activities for 5 year olds';

      const context = await ragSystem.query(ragQuery, 1);
      if (context.length > 0) {
        system += `\n\nCurriculum guidance: ${context[0].content.slice(0, 250)}`;
      }
    } catch (e) {
      console.warn('[server] RAG context fetch error:', e.message);
    }
  }

  // Try multiple times to generate a unique question
  const maxAttempts = 5;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let question = null;

    try {
      const resp = await client.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: [
          { role: 'system', content: system + ' Keep output short and child-appropriate. Generate a unique question.' },
          { role: 'user', content: subjectPrompt }
        ],
        max_tokens: 200,
        temperature: 0.9 + (attempt * 0.1)  // Increase randomness with each attempt
      });

      let out = resp.choices?.[0]?.message?.content || '';
      out = out.trim();

      const jsonMatch = out.match(/\{[\s\S]*\}/);
      const jsonText = jsonMatch ? jsonMatch[0] : out;

      try {
        const parsed = JSON.parse(jsonText);
        if (parsed.childQuestion && parsed.childQuestion.includes('NAME')) {
          parsed.childQuestion = parsed.childQuestion.replace(/NAME/g, childName);
        }
        question = parsed;
      } catch (e) {
        // Fallback: generate random math question
        question = generateRandomMathQuestion();
      }
    } catch (err) {
      console.warn('[server] generateKidQuestion error:', err?.message || err);
      question = generateRandomMathQuestion();
    }

    // Check if this question has been asked before
    if (question && question.questionPlain) {
      if (!hasAskedQuestion(childName, subject, question.questionPlain)) {
        // New question! Mark it as asked and return
        markQuestionAsAsked(childName, subject, question.questionPlain);
        return question;
      } else {
        console.log(`[server] Question already asked (attempt ${attempt + 1}): "${question.questionPlain}"`);
      }
    }
  }

  // If we couldn't generate a unique question after max attempts,
  // generate a guaranteed unique random math question
  console.warn('[server] Could not generate unique question from LLM, using random fallback');
  return generateUniqueRandomQuestion(childName, subject);
}

// Helper function to generate a random math question with varied props
function generateRandomMathQuestion() {
  const useAddition = Math.random() < 0.5;
  let a = Math.floor(Math.random() * 11); // 0-10
  let b = Math.floor(Math.random() * 11); // 0-10

  if (!useAddition && a < b) {
    // Ensure no negative results for subtraction
    [a, b] = [b, a];
  }

  const opWord = useAddition ? 'plus' : 'minus';
  const answer = useAddition ? a + b : a - b;

  // Varied props and simple language for 5-year-olds
  const additionProps = [
    { item: 'cars', action: 'get', plural: 'cars' },
    { item: 'teddy bears', action: 'get', plural: 'teddy bears' },
    { item: 'cookies', action: 'get', plural: 'cookies' },
    { item: 'balloons', action: 'get', plural: 'balloons' },
    { item: 'toys', action: 'get', plural: 'toys' },
    { item: 'apples', action: 'get', plural: 'apples' },
    { item: 'bananas', action: 'get', plural: 'bananas' },
    { item: 'blocks', action: 'get', plural: 'blocks' },
    { item: 'stickers', action: 'get', plural: 'stickers' },
    { item: 'crayons', action: 'get', plural: 'crayons' },
    { item: 'trucks', action: 'get', plural: 'trucks' },
    { item: 'dolls', action: 'get', plural: 'dolls' }
  ];

  const subtractionProps = [
    { item: 'cookies', action: 'eat', plural: 'cookies' },
    { item: 'candies', action: 'eat', plural: 'candies' },
    { item: 'toys', action: 'give away', plural: 'toys' },
    { item: 'stickers', action: 'give away', plural: 'stickers' },
    { item: 'crayons', action: 'give away', plural: 'crayons' },
    { item: 'balloons', action: 'pop', plural: 'balloons' },
    { item: 'apples', action: 'eat', plural: 'apples' },
    { item: 'cupcakes', action: 'eat', plural: 'cupcakes' },
    { item: 'cars', action: 'give away', plural: 'cars' },
    { item: 'blocks', action: 'put away', plural: 'blocks' }
  ];

  if (useAddition) {
    const prop = additionProps[Math.floor(Math.random() * additionProps.length)];
    return {
      childQuestion: `If you have ${a} ${prop.plural} and ${prop.action} ${b} more, how many ${prop.plural} do you have?`,
      questionPlain: `What is ${a} ${opWord} ${b}?`,
      answer: answer
    };
  } else {
    const prop = subtractionProps[Math.floor(Math.random() * subtractionProps.length)];
    return {
      childQuestion: `If you have ${a} ${prop.plural} and ${prop.action} ${b}, how many are left?`,
      questionPlain: `What is ${a} ${opWord} ${b}?`,
      answer: answer
    };
  }
}

// Generate a guaranteed unique random question by trying different numbers
function generateUniqueRandomQuestion(childName, subject, maxAttempts = 20) {
  for (let i = 0; i < maxAttempts; i++) {
    const question = generateRandomMathQuestion();
    if (!hasAskedQuestion(childName, subject, question.questionPlain)) {
      markQuestionAsAsked(childName, subject, question.questionPlain);
      return question;
    }
  }

  // If still can't find unique question, clear the history and start fresh
  console.warn('[server] Exhausted question pool, clearing history for session');
  clearSessionQuestions(childName, subject);
  const question = generateRandomMathQuestion();
  markQuestionAsAsked(childName, subject, question.questionPlain);
  return question;
}

// ---------- /api/transcribe ----------
app.post('/api/transcribe',
  upload.fields([{ name: 'audio', maxCount: 1 }, { name: 'file', maxCount: 1 }]),
  async (req, res) => {
    try {
      let uploaded = null;
      if (req.files) {
        if (req.files.audio && req.files.audio.length) uploaded = req.files.audio[0];
        else if (req.files.file && req.files.file.length) uploaded = req.files.file[0];
      }

      if (!uploaded) {
        return res.status(400).json({ error: 'No audio file uploaded (expected field "audio" or "file")' });
      }

      const filePath = uploaded.path;
      console.log('[server] Audio file saved:', filePath, 'size:', uploaded.size, 'originalname:', uploaded.originalname);

      try {
        const transcription = await client.audio.transcriptions.create({
          file: fs.createReadStream(filePath),
          model: 'whisper-1',
          language: 'en',  // Force English language detection
          prompt: 'This is a child speaking English, answering math or English questions with numbers or simple words.'  // Context hint for better accuracy
        });
        fs.unlink(filePath, (err) => { if (err) console.warn('unlink err', err); });
        const transcript = transcription?.text || (transcription || '');
        console.log('[server] Transcript:', transcript);
        return res.json({ transcript });
      } catch (err) {
        console.error('[server] /api/transcribe inner ERROR:', err?.message || err);
        if (err?.response) console.error('Response data:', err.response.data || err.response);
        fs.unlink(filePath, (e) => { if (e) console.warn('unlink err after failure', e); });
        return res.status(500).json({ error: 'Transcription failed', detail: (err?.message || String(err)) });
      }
    } catch (outerErr) {
      console.error('[server] /api/transcribe outer error:', outerErr?.message || outerErr);
      return res.status(500).json({ error: 'Unexpected server error in transcribe', detail: (outerErr?.message || String(outerErr)) });
    }
  }
);

// ---------- /api/respond ----------
app.post('/api/respond', async (req, res) => {
  try {
    const {
      transcript = '',
      character = 'pirateparrot',
      childName = 'Friend',
      lastQuestion = '',
      subject = 'math'
    } = req.body;

    const charKey = mapCharacterKey(character);
    console.log('[server] /api/respond', { transcript: transcript.slice(0,160), character: charKey, childName, subject, lastQuestion: lastQuestion.slice(0,160) });
    
    // Get curriculum context from RAG
    let curriculumContext = null;
    if (ragSystem && ragSystem.isInitialized && lastQuestion) {
      try {
        const ragResults = await ragSystem.query(`teaching 5 year old mathematics ${lastQuestion}`, 2);
        if (ragResults.length > 0) {
          curriculumContext = ragResults.map(r => r.content.slice(0, 200)).join(' ');
          console.log('[server] RAG context retrieved:', curriculumContext.slice(0, 100) + '...');
        }
      } catch (e) {
        console.warn('[server] RAG query error:', e.message);
      }
    }

    // Helper: interpret transcript for common intents
    function interpretTranscript(text){
      if(!text || !text.trim()) return { type: 'empty' };
      const t = text.toLowerCase();

      if (/\bdon't have\b|\bdont have\b|\bno\b (apples|pears|things)?\b|\bnone\b|\bno apples\b|\bzero\b/.test(t)) {
        return { type: 'zero', note: 'explicit none' };
      }
      if (/\b(i don't know|i dunno|i dont know|idk|not sure|no idea|maybe)\b/.test(t)) {
        return { type: 'idk' };
      }
      if (/\b(hint|help|show me|tell me|how do|can you show)\b/.test(t)) {
        return { type: 'request_hint' };
      }
      if (/\b(next|skip|another|different|new)\s+(question|one)\b|\bnext\b|\bskip\b/i.test(t)) {
        return { type: 'next_question' };
      }
      if (/^\s*(yes|no|maybe|okay|ok|sure|yep|nah)\b/.test(t)) {
        return { type: 'short_reply' };
      }
      const words = t.split(/\s+/).filter(Boolean);
      if (words.length >= 3 && !t.match(/\d|zero|one|two|three|four|five|six|seven|eight|nine|ten/)) {
        return { type: 'conversational' };
      }
      return { type: 'unknown' };
    }

    async function generateHintForQuestion(questionPlain, characterKey, childName, currentSubject){
      try {
        // Use LLM to generate appropriate hints for both math and English
        const hintSystemPrompt = currentSubject === 'math'
          ? `You are a helpful math teacher for 5-year-olds. Give ONE clear, simple hint to help solve the problem. Use very simple language with words like "count", "fingers", "start with", "take away", "add". Keep it to 1-2 short sentences. Be encouraging and use the child's name ${childName}.`
          : `You are a helpful English teacher for 5-year-olds. Give ONE clear hint in 1 sentence using simple words. Be specific and direct. Use the child's name ${childName}.`;

        const hintPrompt = `Question: "${questionPlain}"\n\nGive a specific, simple hint to help answer this question. Do NOT give away the answer, just guide them.`;

        console.log('[server] Requesting hint for:', questionPlain);

        const hintResp = await client.chat.completions.create({
          model: 'gpt-4o-mini',
          messages: [
            { role: 'system', content: hintSystemPrompt },
            { role: 'user', content: hintPrompt }
          ],
          max_tokens: 100,
          temperature: 0.7
        });

        let hintText = hintResp.choices?.[0]?.message?.content || '';
        hintText = hintText.trim();

        console.log('[server] Generated hint:', hintText);

        if (hintText && hintText.length > 5) {
          // Style the hint with the character voice
          const styled = await styleReplyWithLLM(hintText, characterKey, childName);
          return styled || hintText;
        }

        // Fallback hints
        if (currentSubject === 'math') {
          return `Try using your fingers to count, ${childName}. You can do it!`;
        } else {
          return `Think carefully, ${childName}. You can do this!`;
        }

      } catch (e) {
        console.error('generateHintForQuestion error:', e);
        if (currentSubject === 'math') {
          return `Use your fingers to count, ${childName}. Give it a try!`;
        }
        return `Think about the question, ${childName}. Give it your best try!`;
      }
    }

    let parsedChild = parseIntegerFromText(transcript);
    const intent = interpretTranscript(transcript);

    if (intent.type === 'zero' && parsedChild === null) {
      parsedChild = 0;
      console.log('[server] Interpreted explicit ZERO from conversational phrase.');
    }

    // If no lastQuestion -> greeting + first Q
    if (!lastQuestion || !lastQuestion.trim()) {
      // Subject-specific greeting
      const subjectName = subject === 'math' ? 'numbers' : 'English';
      const greetingBase = charKey === 'pirateparrot'
        ? `Ahoy, ${childName}! Ready to have fun with ${subjectName}, matey?`
        : `Hey ${childName}! Ready for a fun ${subjectName} game? Let's go!`;
      const greetingStyled = await styleReplyWithLLM(greetingBase, charKey, childName);

      // Generate first question using generateKidQuestion with subject
      let firstQ = null;
      try {
        firstQ = await generateKidQuestion(charKey, childName, subject);
      } catch (e) {
        console.warn('[server] generateKidQuestion failed for first question:', e.message);
      }

      // If generateKidQuestion succeeded, use it
      if (firstQ && firstQ.childQuestion) {
        return res.json({
          isGreeting: true,
          greeting: greetingStyled,
          question: firstQ.childQuestion,
          questionPlain: firstQ.questionPlain || firstQ.childQuestion
        });
      }

      // Fallback for math only (if generateKidQuestion failed)
      if (subject === 'math') {
        let a = Math.floor(Math.random()*6);
        let b = Math.floor(Math.random()*6);
        const op = Math.random() < 0.5 ? '+' : '-';

        if (op === '-' && a < b) {
          const temp = a;
          a = b;
          b = temp;
        }
        if (op === '-' && a === 0) {
          a = Math.floor(Math.random()*3) + 2;
        }

        const qPlain = op === '+' ? `What is ${a} plus ${b}?` : `What is ${a} minus ${b}?`;
        const childQuestionBase = (op === '+')
          ? `If I had ${a} ducks and I got ${b} more, how many ducks would I have, ${childName}?`
          : `If I had ${a} ducks and I gave away ${b}, how many ducks are left, ${childName}?`;

        const qStyled = await styleReplyPreserveNumbers(childQuestionBase, charKey, childName, curriculumContext);
        const hasDigits = /\d/.test(qStyled || '');
        const finalQuestion = hasDigits ? qStyled : childQuestionBase || qPlain;
        const canonical = canonicalQuestionPlainFromChildQuestion(finalQuestion, qPlain);

        return res.json({
          isGreeting: true,
          greeting: greetingStyled,
          question: finalQuestion,
          questionPlain: canonical || qPlain
        });
      }

      // For English, if generateKidQuestion failed, return error
      return res.status(500).json({ error: 'Failed to generate question for ' + subject });
    }

    // Otherwise evaluate lastQuestion
    const qParsed = parseQuestion(lastQuestion);
    console.log('[server] qParsed:', qParsed, 'intent:', intent, 'parsedChild:', parsedChild);

    // Next question request
    if (intent.type === 'next_question') {
      console.log('[server] User requested next question');
      const ackBase = `Okay ${childName}, let's try a different one!`;
      const ackStyled = await styleReplyWithLLM(ackBase, charKey, childName, curriculumContext);

      let nextQ = null;
      try {
        nextQ = await generateKidQuestion(charKey, childName, subject);
      } catch (e) {
        console.warn('[server] generateKidQuestion failed for next question:', e.message);
      }

      if (nextQ && nextQ.childQuestion) {
        return res.json({
          text: ackStyled,
          isQuestion: true,
          question: nextQ.childQuestion,
          questionPlain: nextQ.questionPlain || nextQ.childQuestion
        });
      }

      // Fallback if question generation fails
      return res.json({
        text: `Sure ${childName}! Let me think of another question for you.`,
        isQuestion: false
      });
    }

    // Hint request
    if (intent.type === 'request_hint' || (req.body.requestHint === true)) {
      const hint = await generateHintForQuestion(lastQuestion, charKey, childName, subject);
      return res.json({ text: hint, isQuestion: true, question: lastQuestion, hint: true });
    }

    if (intent.type === 'idk') {
      const hint = await generateHintForQuestion(lastQuestion, charKey, childName, subject);
      console.log('[server] Generated hint for "I dont know":', hint);
      console.log('[server] Hint length:', hint ? hint.length : 0);

      if (!hint || hint.length < 5) {
        console.warn('[server] Hint too short or missing, using fallback');
        const fallbackHint = subject === 'phonics'
          ? `Think about the sound the letter makes, ${childName}. Say it out loud!`
          : `Think about the question carefully, ${childName}. You can do it!`;
        return res.json({ text: fallbackHint, isQuestion: true, question: lastQuestion, hint: true });
      }

      return res.json({ text: hint, isQuestion: true, question: lastQuestion, hint: true });
    }

    if (intent.type === 'conversational' || intent.type === 'short_reply' ) {
      const ackBase = intent.type === 'short_reply' ? `Okay, ${childName}!` : `Oh, thanks for telling me, ${childName}!`;
      const ackStyled = await styleReplyWithLLM(ackBase, charKey, childName, curriculumContext);

      const followBase = subject === 'math'
        ? `Would you like a hint or do you want to try a guess? Say 'hint' or say a number.`
        : `Would you like a hint or do you want to try an answer? Say 'hint' or give it a try!`;
      const follow = await styleReplyWithLLM(followBase, charKey, childName, curriculumContext);
      return res.json({ text: `${ackStyled} ${follow}`, isQuestion: false, options: ['hint', 'answer'] });
    }

    // For English, use LLM to evaluate text answers
    if (subject === 'english') {
      if (!transcript || transcript.trim().length === 0) {
        const base = `I couldn't hear your answer. Can you try again, ${childName}?`;
        const styled = await styleReplyWithLLM(base, charKey, childName, curriculumContext);
        return res.json({ text: styled, isQuestion: false });
      }

      // Use LLM to evaluate if the answer is reasonable for the question
      try {
        const evalSystemPrompt = `You are evaluating a 5-year-old child's answer to an English question. Be encouraging and generous. Accept synonyms, similar words, and close answers.`;

        const evalPrompt = `Question: "${lastQuestion}"\nChild's answer: "${transcript}"\n\nIs this answer correct or reasonable? Reply with JSON only: {"correct": true/false, "feedback": "why"}`;

        const evalResp = await client.chat.completions.create({
          model: 'gpt-4o-mini',
          messages: [
            { role: 'system', content: evalSystemPrompt },
            { role: 'user', content: evalPrompt }
          ],
          max_tokens: 100,
          temperature: 0.2
        });

        let evalText = evalResp.choices?.[0]?.message?.content || '';
        console.log('[server] Evaluation response:', evalText);

        const evalMatch = evalText.match(/\{[\s\S]*\}/);
        const evalResult = evalMatch ? JSON.parse(evalMatch[0]) : { correct: false, feedback: 'unclear' };

        if (evalResult.correct) {
          // Correct answer - generate next question
          const baseReply = `Well done, ${childName}! That's right!`;
          const styledReply = await styleReplyWithLLM(baseReply, charKey, childName, curriculumContext);

          let nextQ = null;
          try {
            nextQ = await generateKidQuestion(charKey, childName, subject);
          } catch (e) {
            console.warn('[server] generateKidQuestion failed:', e.message);
          }

          if (nextQ && nextQ.childQuestion) {
            return res.json({
              text: styledReply,
              isQuestion: true,
              question: nextQ.childQuestion,
              questionPlain: nextQ.questionPlain || nextQ.childQuestion,
              correct: true
            });
          }
        } else {
          // Incorrect answer - provide helpful hint
          console.log('[server] Answer incorrect, generating hint...');
          const hint = await generateHintForQuestion(lastQuestion, charKey, childName, subject);
          console.log('[server] Generated hint for incorrect answer:', hint);

          const feedbackText = `Nice try, ${childName}! ${hint}`;

          return res.json({
            text: feedbackText,
            isQuestion: true,
            question: lastQuestion,
            correct: false
          });
        }

      } catch (e) {
        console.warn('[server] Answer evaluation error:', e.message);
        const base = `I heard you say "${transcript}". Let's try another question!`;
        const styled = await styleReplyWithLLM(base, charKey, childName, curriculumContext);

        let nextQ = null;
        try {
          nextQ = await generateKidQuestion(charKey, childName, subject);
        } catch (err) {
          console.warn('[server] generateKidQuestion fallback failed:', err.message);
        }

        if (nextQ && nextQ.childQuestion) {
          return res.json({
            text: styled,
            isQuestion: true,
            question: nextQ.childQuestion,
            questionPlain: nextQ.questionPlain || nextQ.childQuestion
          });
        }

        return res.json({ text: styled, isQuestion: false });
      }
    }

    // For Math subject, use numeric evaluation
    if (parsedChild === null && subject === 'math') {
      const base = `I couldn't hear a number — you can try a guess or say 'hint' if you'd like help, ${childName}.`;
      const styled = await styleReplyWithLLM(base, charKey, childName, curriculumContext);
      return res.json({ text: styled, isQuestion: false });
    }

    if (qParsed) {
      const correct = parsedChild === qParsed.expected;
      const baseReply = correct ? `Well done, ${childName}!` : `Almost, ${childName} — try again!`;
      const styledReply = await styleReplyWithLLM(baseReply, charKey, childName, curriculumContext);

      if (correct) {
        let nextQ = null;
        if (typeof generateKidQuestion === 'function') {
          try { nextQ = await generateKidQuestion(charKey, childName, subject); } catch(e) { nextQ = null; }
        }
        if (!nextQ) {
          // Use the guaranteed unique question generator
          nextQ = generateUniqueRandomQuestion(childName, subject);
        }

        return res.json({
          text: styledReply,
          isQuestion: true,
          question: nextQ.childQuestion,
          questionPlain: nextQ.questionPlain,
          correct: true,
          expected: qParsed.expected
        });
      }

      return res.json({
        text: styledReply,
        isQuestion: false,
        correct: false,
        expected: qParsed.expected
      });
    }

    const fallbackBase = `Hmm, I don't know that question — let's try a new one, ${childName}!`;
    const fallbackStyled = await styleReplyWithLLM(fallbackBase, charKey, childName, curriculumContext);

    // Use the guaranteed unique question generator
    const fallbackQ = generateUniqueRandomQuestion(childName, subject);

    return res.json({
      text: fallbackStyled,
      isQuestion: true,
      question: fallbackQ.childQuestion,
      questionPlain: fallbackQ.questionPlain
    });

  } catch (err) {
    console.error('[server] /api/respond error:', err?.message || err);
    return res.status(500).json({ error: 'Response generation failed', detail: (err?.message || String(err)) });
  }
});

// ---------- /api/tts ----------
app.post('/api/tts', async (req, res) => {
  try {
    const { text = '', character = 'pirateparrot', stream = false } = req.body;
    if (!text) return res.status(400).json({ error: 'No text' });

    console.log('[server] /api/tts for', character, 'text len', text.length, 'streaming:', stream);

    // Map character to appropriate voice
    // Available OpenAI TTS voices:
    // - alloy: Neutral, balanced (default)
    // - echo: Male, clear
    // - fable: British male, expressive
    // - onyx: Deep, assertive, strong masculine (SELECTED for PirateParrot - confident, bold)
    // - nova: Warm, soft, gentle feminine (SELECTED for SunnySquirrel - friendly, nurturing)
    // - shimmer: Soft, gentle feminine
    const voiceMap = {
      'pirateparrot': 'onyx',     // Deep, assertive voice - perfect for a confident pirate parrot
      'sunnysquirrel': 'nova'     // Warm, gentle voice - perfect for a friendly squirrel
    };
    const charKey = (character || '').toLowerCase();
    const voice = voiceMap[charKey] || (charKey.includes('squirrel') || charKey.includes('sunny') ? 'nova' : 'onyx');

    console.log('[server] Using voice:', voice, 'for character:', character);
    const model = 'tts-1'; // Use tts-1 for lower latency

    if (stream) {
      // Streaming response - start sending audio as soon as first chunk is ready
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Transfer-Encoding', 'chunked');

      const speechStream = await client.audio.speech.create({
        model,
        voice,
        input: text,
        response_format: 'mp3'
      });

      // Stream the audio chunks directly to the response
      const readable = speechStream.body;
      readable.pipe(res);

      readable.on('error', (err) => {
        console.error('[server] TTS stream error:', err?.message || err);
        if (!res.headersSent) {
          res.status(500).json({ error: 'TTS streaming failed' });
        }
      });

      readable.on('end', () => {
        console.log('[server] TTS stream completed');
      });
    } else {
      // Non-streaming response (legacy support)
      const speechResp = await client.audio.speech.create({
        model,
        voice,
        input: text
      });

      const arrayBuffer = await speechResp.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);
      console.log('[server] TTS bytes:', buffer.length);
      return res.json({ audio: buffer.toString('base64'), mime: 'audio/mpeg' });
    }
  } catch (err) {
    console.error('[server] /api/tts error:', err?.message || err);
    if (err?.response) console.error('TTS response data:', err.response.data || err.response);
    return res.status(500).json({ error: 'TTS failed', detail: (err?.message || String(err)) });
  }
});

app.get('/health', (req, res) => res.json({ status: 'ok', time: new Date().toISOString() }));

// Test RAG endpoint
app.get('/api/test-rag', async (req, res) => {
  if (!ragSystem || !ragSystem.isInitialized) {
    return res.json({ error: 'RAG not initialized' });
  }
  
  const query = req.query.q || 'teaching 5 year old addition';
  const results = await ragSystem.query(query, 3);
  
  res.json({
    query,
    resultsCount: results.length,
    results: results.map(r => ({
      subject: r.subject,
      source: r.metadata.source,
      preview: r.content.slice(0, 300) + '...'
    }))
  });
});

app.get('/', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));

app.listen(PORT, () => {
  console.log(`Voicebot demo server running on http://localhost:${PORT}`);
  if (!OPENAI_KEY) console.log('WARNING: OPENAI_API_KEY is not set in .env — add it before enabling audio/LLM features.');
  else console.log('OPENAI_API_KEY found in environment.');
});