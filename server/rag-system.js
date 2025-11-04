// server/rag-system.js
// RAG (Retrieval-Augmented Generation) system for curriculum-based responses

const fs = require('fs');
const path = require('path');
const { OpenAIEmbeddings } = require('@langchain/openai');
const { FaissStore } = require('@langchain/community/vectorstores/faiss');
const { RecursiveCharacterTextSplitter } = require('langchain/text_splitter');
const { Document } = require('langchain/document');

class RAGSystem {
  constructor(openAIApiKey) {
    this.apiKey = openAIApiKey;
    this.vectorStore = null;
    this.embeddings = new OpenAIEmbeddings({
      openAIApiKey: this.apiKey,
      modelName: 'text-embedding-3-small' // cheaper and faster
    });
    this.curriculumDir = path.join(__dirname, '..', 'curriculum');
    this.vectorStoreDir = path.join(__dirname, '..', 'vector-store');
    this.isInitialized = false;
  }

  /**
   * Initialize the RAG system - load or create vector store
   */
  async initialize() {
    try {
      console.log('[RAG] Initializing RAG system...');
      
      // Try to load existing vector store
      if (fs.existsSync(this.vectorStoreDir)) {
        console.log('[RAG] Loading existing vector store...');
        this.vectorStore = await FaissStore.load(
          this.vectorStoreDir,
          this.embeddings
        );
        console.log('[RAG] Vector store loaded successfully.');
      } else {
        console.log('[RAG] No existing vector store found. Creating new one...');
        await this.createVectorStore();
      }
      
      this.isInitialized = true;
      console.log('[RAG] RAG system initialized successfully.');
      return true;
    } catch (error) {
      console.error('[RAG] Initialization error:', error.message);
      this.isInitialized = false;
      return false;
    }
  }

  /**
   * Create vector store from curriculum documents
   */
  async createVectorStore() {
    try {
      // Read all curriculum files
      const documents = await this.loadCurriculumDocuments();
      
      if (documents.length === 0) {
        throw new Error('No curriculum documents found');
      }

      console.log(`[RAG] Loaded ${documents.length} curriculum documents`);

      // Split documents into chunks
      const textSplitter = new RecursiveCharacterTextSplitter({
        chunkSize: 1000,
        chunkOverlap: 200,
        separators: ['\n## ', '\n### ', '\n\n', '\n', ' ', '']
      });

      const splitDocs = await textSplitter.splitDocuments(documents);
      console.log(`[RAG] Split into ${splitDocs.length} chunks`);

      // Create vector store
      this.vectorStore = await FaissStore.fromDocuments(
        splitDocs,
        this.embeddings
      );

      // Save vector store to disk
      if (!fs.existsSync(this.vectorStoreDir)) {
        fs.mkdirSync(this.vectorStoreDir, { recursive: true });
      }
      await this.vectorStore.save(this.vectorStoreDir);
      
      console.log('[RAG] Vector store created and saved successfully');
    } catch (error) {
      console.error('[RAG] Error creating vector store:', error.message);
      throw error;
    }
  }

  /**
   * Load curriculum markdown files
   */
  async loadCurriculumDocuments() {
    const documents = [];
    
    if (!fs.existsSync(this.curriculumDir)) {
      console.warn('[RAG] Curriculum directory not found:', this.curriculumDir);
      return documents;
    }

    const files = fs.readdirSync(this.curriculumDir)
      .filter(f => f.endsWith('.md'));

    for (const file of files) {
      const filePath = path.join(this.curriculumDir, file);
      const content = fs.readFileSync(filePath, 'utf-8');
      
      // Extract subject from filename
      const subject = file.replace('fs2-', '').replace('-curriculum.md', '');
      
      documents.push(new Document({
        pageContent: content,
        metadata: {
          source: file,
          subject: subject,
          type: 'curriculum'
        }
      }));
      
      console.log(`[RAG] Loaded ${file} (${content.length} chars)`);
    }

    return documents;
  }

  /**
   * Query the RAG system for relevant curriculum content
   * @param {string} query - The question or topic to search for
   * @param {number} topK - Number of results to return
   * @returns {Promise<Array>} Array of relevant document chunks
   */
  async query(query, topK = 3) {
    if (!this.isInitialized || !this.vectorStore) {
      console.warn('[RAG] RAG system not initialized');
      return [];
    }

    try {
      const results = await this.vectorStore.similaritySearch(query, topK);
      
      console.log(`[RAG] Query: "${query.slice(0, 100)}..."`);
      console.log(`[RAG] Found ${results.length} relevant chunks`);
      
      return results.map(doc => ({
        content: doc.pageContent,
        metadata: doc.metadata,
        subject: doc.metadata.subject || 'unknown'
      }));
    } catch (error) {
      console.error('[RAG] Query error:', error.message);
      return [];
    }
  }

  /**
   * Get educational context for a math question
   */
  async getEducationalContext(question, childAge = 5) {
    const queries = [
      `math question: ${question}`,
      `teaching ${childAge} year old addition subtraction`,
      `FS2 mathematics learning objectives`
    ];

    const allResults = [];
    for (const q of queries) {
      const results = await this.query(q, 2);
      allResults.push(...results);
    }

    // Deduplicate and return top results
    const unique = Array.from(new Map(
      allResults.map(r => [r.content, r])
    ).values()).slice(0, 5);

    return unique;
  }

  /**
   * Generate enhanced response using RAG context
   */
  async enhanceResponse(baseResponse, question, subject = 'math') {
    if (!this.isInitialized) {
      return baseResponse;
    }

    try {
      // Get relevant curriculum content
      const context = await this.query(`${subject} ${question}`, 2);
      
      if (context.length === 0) {
        return baseResponse;
      }

      // Extract teaching strategies from context
      const teachingTips = context
        .map(c => c.content)
        .join('\n\n')
        .slice(0, 500); // Limit context size

      return {
        response: baseResponse,
        curriculumContext: teachingTips,
        hasContext: true,
        sources: context.map(c => c.metadata.source)
      };
    } catch (error) {
      console.error('[RAG] Enhancement error:', error.message);
      return baseResponse;
    }
  }

  /**
   * Get age-appropriate teaching strategy
   */
  async getTeachingStrategy(topic, childAge = 5) {
    const query = `FS2 teaching strategies for ${topic} age ${childAge}`;
    const results = await this.query(query, 2);
    
    if (results.length === 0) return null;

    return {
      strategies: results.map(r => r.content.slice(0, 300)),
      activities: results
        .filter(r => r.content.toLowerCase().includes('activity') || 
                     r.content.toLowerCase().includes('game'))
        .map(r => r.content.slice(0, 200))
    };
  }

  /**
   * Refresh vector store (call this if curriculum files change)
   */
  async refresh() {
    console.log('[RAG] Refreshing vector store...');
    
    // Delete existing store
    if (fs.existsSync(this.vectorStoreDir)) {
      fs.rmSync(this.vectorStoreDir, { recursive: true, force: true });
    }
    
    // Recreate
    await this.createVectorStore();
    this.isInitialized = true;
    
    console.log('[RAG] Vector store refreshed');
  }
}

module.exports = { RAGSystem };