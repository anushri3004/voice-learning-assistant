# 🎓 Voice Learning Assistant

An interactive voice-based learning application designed for 5-year-old children, featuring AI-powered tutors with distinct personalities and voices.

## ✨ Features

### 🎭 Character Tutors
- **PirateParrot** 🦜 - Assertive, confident voice (OpenAI TTS "onyx")
- **SunnySquirrel** 🐿️ - Gentle, nurturing voice (OpenAI TTS "nova")

### 📚 Learning Subjects
- **Mathematics** - Addition and subtraction (0-10)
- **English** - Vocabulary, rhyming, opposites

### 🎨 Kid-Friendly UI
- Beautiful pastel gradient backgrounds
- Clean, accessible design (colorblind-friendly)
- Expanded chat window for conversation history
- Glass morphism effects
- Responsive layout

### 🤖 AI-Powered Features
- **Speech Recognition** - OpenAI Whisper API
- **Natural Conversation** - GPT-4 for contextual responses
- **Text-to-Speech** - Character-specific voices
- **RAG System** - UK FS2 curriculum-guided teaching
- **Smart Question Generation** - Avoids repetition
- **Adaptive Hints** - Provides help after multiple attempts

## 🚀 Getting Started

### Prerequisites
- Node.js (v14 or higher)
- OpenAI API key

### Installation

1. Clone the repository:
```bash
git clone <your-repo-url>
cd voicebot-demo
```

2. Install dependencies:
```bash
npm install
```

3. Create a `.env` file in the root directory:
```env
OPENAI_API_KEY=your_openai_api_key_here
PORT=3000
```

4. Start the server:
```bash
node server/voicebot-server.js
```

5. Open your browser and navigate to:
```
http://localhost:3000
```

## 📁 Project Structure

```
voicebot-demo/
├── server/
│   ├── voicebot-server.js    # Main server with API endpoints
│   └── rag-system.js          # RAG implementation for curriculum
├── public/
│   ├── index.html             # Main UI with pastel gradients
│   ├── voicebot-client-chat.js # Client-side logic
│   └── Images/                # Character avatars
├── curriculum/
│   ├── fs2-math-curriculum.md    # UK FS2 math curriculum
│   └── fs2-english-curriculum.md # UK FS2 English curriculum
├── vector-store/              # FAISS vector store for RAG
└── package.json
```

## 🎯 How It Works

1. **Select Character** - Choose PirateParrot or SunnySquirrel
2. **Choose Subject** - Math or English
3. **Enter Child's Name** - Personalizes the experience
4. **Start Learning** - Hold the microphone button to answer questions
5. **Get Feedback** - Receive encouragement and hints as needed

## 🔧 Technical Stack

### Backend
- **Node.js** + Express
- **OpenAI API** - Whisper (STT), GPT-4 (responses), TTS (voices)
- **FAISS** - Vector storage for RAG
- **Multer** - File uploads
- **dotenv** - Environment configuration

### Frontend
- **Vanilla JavaScript** - No frameworks
- **MediaRecorder API** - Audio recording
- **Fetch API** - Backend communication
- **CSS Grid/Flexbox** - Responsive layout

## 🎨 UI Design Highlights

- **Pastel Gradient Backgrounds** - Soft blue → lavender → pink
- **White Chat Area** - Clean, distraction-free conversation
- **Compact Header** - More space for chat history
- **Character Cards** - Visual selection with hover effects
- **Gradient Record Button** - Purple gradient with pulse animation

## 🔐 Security Notes

- Never commit your `.env` file
- Keep your OpenAI API key secure
- The `.gitignore` excludes sensitive files

## 📝 API Endpoints

- `POST /api/transcribe` - Convert audio to text (Whisper)
- `POST /api/respond` - Generate tutor responses (GPT-4)
- `POST /api/tts` - Convert text to speech with character voices
- `GET /health` - Health check
- `GET /api/test-rag` - Test RAG system

## 🎓 Curriculum Integration

The application uses RAG (Retrieval-Augmented Generation) to align questions with the UK Foundation Stage 2 (FS2) curriculum for:
- **Mathematics** - Number recognition, addition, subtraction
- **English** - Phonics, vocabulary, early literacy

## 🐛 Troubleshooting

### Microphone not working
- Ensure browser has microphone permissions
- Use HTTPS or localhost (required for MediaRecorder API)

### Audio not playing
- Click anywhere on the page first (browser autoplay policy)
- Check that system volume is not muted

### Server crashes
- Verify OpenAI API key is valid
- Check Node.js version (v14+)
- Ensure port 3000 is not in use

## 📄 License

This project is for educational purposes.

## 🙏 Acknowledgments

- OpenAI for Whisper, GPT-4, and TTS APIs
- UK FS2 Curriculum guidelines
- Claude Code for development assistance

---

**Built with ❤️ for young learners**

🤖 Generated with [Claude Code](https://claude.com/claude-code)
