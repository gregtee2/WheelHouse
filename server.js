// WheelHouse Server with CBOE Proxy and Settings API
// Serves static files AND proxies CBOE requests to avoid CORS

// Load environment variables FIRST
require('dotenv').config();

const express = require('express');
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { execSync, spawn } = require('child_process');
const { Server: SocketIOServer } = require('socket.io');

// Initialize secure storage if running in Electron mode
const secureStore = require('./src/secureStore');
if (process.env.WHEELHOUSE_ENCRYPTION_KEY) {
    secureStore.initialize(process.env.WHEELHOUSE_ENCRYPTION_KEY);
    // Migrate any secrets from .env to secure storage (one-time)
    secureStore.migrateFromEnv();
}

// Import route modules
const settingsRoutes = require('./src/routes/settingsRoutes');
const schwabRoutes = require('./src/routes/schwabRoutes');
const { schwabApiCall } = schwabRoutes; // For internal option chain calls
const wisdomRoutes = require('./src/routes/wisdomRoutes');
const cboeRoutes = require('./src/routes/cboeRoutes');
const updateRoutes = require('./src/routes/updateRoutes');
const aiRoutes = require('./src/routes/aiRoutes');
const scannerRoutes = require('./src/routes/scannerRoutes');
const streamingRoutes = require('./src/routes/streamingRoutes');
const summaryRoutes = require('./src/routes/summaryRoutes');
const coachingRoutes = require('./src/routes/coachingRoutes');
const autonomousRoutes = require('./src/routes/autonomousRoutes');

// ============================================================================
// UTILITY MODULES (extracted for modularity)
// ============================================================================
const { formatExpiryForCBOE, parseExpiryDate, calculateDTE } = require('./src/utils/dateHelpers');
const { getLocalVersion, getChangelog, detectGPU, MODEL_VRAM_REQUIREMENTS, MIME_TYPES, compareVersions } = require('./src/utils/serverHelpers');

// ============================================================================
// SERVICE MODULES (extracted for modularity)
// ============================================================================
const CacheService = require('./src/services/CacheService');
const DiscoveryService = require('./src/services/DiscoveryService');
const AIService = require('./src/services/AIService');
const WisdomService = require('./src/services/WisdomService');
const promptBuilders = require('./src/services/promptBuilders');
const DataService = require('./src/services/DataService');
const TechnicalService = require('./src/services/TechnicalService');
const CoachingService = require('./src/services/CoachingService');
const AutonomousTraderService = require('./src/services/AutonomousTraderService');
const TraderDatabase = require('./src/services/TraderDatabase');

// Destructure AI functions for backward compatibility (used throughout server.js)
const { callAI, callGrok, callOllama, callMoE } = AIService;

// Destructure Wisdom functions for backward compatibility  
const { loadWisdom, saveWisdom, generateEmbedding, cosineSimilarity, searchWisdom, regenerateAllEmbeddings } = WisdomService;

// Destructure prompt builders for backward compatibility
const { 
    buildDeepDivePrompt, 
    buildCheckupPrompt, 
    buildTradeParsePrompt, 
    buildDiscordTradeAnalysisPrompt,
    buildCritiquePrompt,
    buildTradePrompt,
    buildIdeaPrompt,
    buildStrategyAdvisorPrompt
} = promptBuilders;

// Destructure data functions for backward compatibility
const {
    fetchJson,
    fetchJsonHttp,
    fetchText,
    fetchTickerIVData,
    estimateIVRank,
    fetchOptionPremium,
    fetchOptionPremiumSchwab,
    fetchOptionPremiumCBOE,
    fetchDeepDiveData
} = DataService;

// ============================================================================
// CENTRALIZED MARKET DATA SERVICE
// All features should use this for consistent, reliable pricing
// ============================================================================
const MarketDataService = require('./src/services/MarketDataService');
MarketDataService.initialize(schwabApiCall);

const PORT = process.env.PORT || 8888;
const app = express();

// ============================================================================
// DATA CACHE - Re-exported from CacheService for backward compatibility
// ============================================================================
const { tickerDataCache, optionPremiumCache, CACHE_TTL, getCacheKey, logCache } = CacheService;

// Parse JSON request bodies
app.use(express.json({ limit: '50mb' }));  // Large limit for image uploads

// ============================================================================
// LOCAL-ONLY SECURITY
// WheelHouse is a single-machine app: the server binds to 127.0.0.1 and every
// request must come from loopback with a localhost Host header. The Host check
// blocks DNS-rebinding (a malicious website resolving its own domain to
// 127.0.0.1 and talking to this server through the browser).
// ============================================================================
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function isLoopbackAddress(addr) {
    return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function getHostname(hostHeader) {
    if (!hostHeader) return '';
    // IPv6 literal: [::1]:8888
    if (hostHeader.startsWith('[')) {
        const end = hostHeader.indexOf(']');
        return end === -1 ? '' : hostHeader.slice(0, end + 1).toLowerCase();
    }
    return hostHeader.split(':')[0].toLowerCase();
}

function isLocalOrigin(origin) {
    if (!origin) return false;
    try {
        const u = new URL(origin);
        return (u.protocol === 'http:' || u.protocol === 'https:') && LOCAL_HOSTNAMES.has(u.hostname.toLowerCase());
    } catch {
        return false;
    }
}

app.use((req, res, next) => {
    const remote = req.socket.remoteAddress || '';
    const hostname = getHostname(req.headers.host);
    const origin = req.headers.origin;

    if (!isLoopbackAddress(remote) || !LOCAL_HOSTNAMES.has(hostname) || (origin && !isLocalOrigin(origin))) {
        console.warn(`[SECURITY] Blocked non-local request: ${req.method} ${req.path} remote=${remote} host=${req.headers.host || ''} origin=${origin || ''}`);
        return res.status(403).json({ error: 'WheelHouse only accepts requests from this computer' });
    }

    // Reflect only local origins (never '*')
    if (origin) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') {
        return res.sendStatus(204);
    }
    next();
});

// Health check endpoint (for live indicator)
app.get('/api/health', (req, res) => {
    res.json({ 
        status: 'ok', 
        uptime: process.uptime(),
        timestamp: Date.now()
    });
});

// Mount settings API routes
app.use('/api/settings', settingsRoutes);

// Mount Schwab API routes
app.use('/api/schwab', schwabRoutes);

// Mount wisdom API routes (Vector RAG for trading rules)
app.use('/api/wisdom', wisdomRoutes);

// Initialize and mount CBOE/Yahoo routes
cboeRoutes.init({
    fetchJson,
    fetchTickerIVData
});
app.use('/api', cboeRoutes);

// Initialize and mount Update routes
updateRoutes.init({
    fetchJson,
    fetchText,
    getLocalVersion,
    compareVersions,
    rootDir: __dirname
});
app.use('/api', updateRoutes);

// Initialize and mount AI routes
aiRoutes.init({
    AIService,
    DataService,
    DiscoveryService,
    promptBuilders,
    MarketDataService,
    TechnicalService,
    CoachingService,
    formatExpiryForCBOE,
    detectGPU,
    fetchJsonHttp,
    MODEL_VRAM_REQUIREMENTS
});
app.use('/api/ai', aiRoutes);

// Mount Scanner routes (wheel candidate scanner)
scannerRoutes.init({ DataService });
app.use('/api/scanner', scannerRoutes);

// Initialize and mount Summary routes (weekly summaries)
summaryRoutes.init({ AIService, promptBuilders });
app.use('/api/summary', summaryRoutes);

// Initialize and mount Coaching routes (trading coach)
coachingRoutes.init({ CoachingService });
app.use('/api/coaching', coachingRoutes);

// Initialize and mount Autonomous Trader routes
autonomousRoutes.init({ AutonomousTrader: AutonomousTraderService, TraderDB: TraderDatabase });
app.use('/api/autonomous', autonomousRoutes);


// Only these paths under the project root are served over HTTP
const STATIC_ALLOWED_PREFIXES = ['css/', 'js/', 'docs/', 'images/', 'sounds/'];

// Main request handler (converted to Express middleware)
// Now only handles static file serving - all API routes moved to route modules
const mainHandler = async (req, res, next) => {
    try {
        const url = new URL(req.url, `http://localhost:${PORT}`);
        
        // Skip all API routes - they're handled by Express routers
        if (url.pathname.startsWith('/api/')) {
            return next();
        }
    
        // Static file serving - allowlist only. Everything else in the project
        // folder (.env, .secure-store, data/, wisdom.json, temp_*.json, .git, ...)
        // must never be reachable over HTTP.
        let filePath = url.pathname;
        if (filePath === '/') filePath = '/index.html';

        let decodedPath;
        try {
            decodedPath = decodeURIComponent(filePath);
        } catch {
            res.writeHead(400, { 'Content-Type': 'text/plain' });
            return res.end('Bad request');
        }

        const fullPath = path.resolve(__dirname, '.' + decodedPath);
        const relPath = path.relative(__dirname, fullPath).split(path.sep).join('/');
        const isAllowed = relPath === 'index.html' || STATIC_ALLOWED_PREFIXES.some(prefix => relPath.startsWith(prefix));

        if (!isAllowed || relPath.includes('..') || path.isAbsolute(relPath)) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            return res.end('File not found');
        }

        const ext = path.extname(fullPath);
        const contentType = MIME_TYPES[ext] || 'application/octet-stream';

        try {
            const content = fs.readFileSync(fullPath);
            res.writeHead(200, { 'Content-Type': contentType });
            res.end(content);
        } catch (e) {
            if (e.code === 'ENOENT') {
                res.writeHead(404, { 'Content-Type': 'text/plain' });
                res.end('File not found');
            } else {
                res.writeHead(500, { 'Content-Type': 'text/plain' });
                res.end('Server error');
            }
        }
    } catch (err) {
        // Top-level error handler for mainHandler
        console.error('[SERVER] Unhandled error in mainHandler:', err.message);
        if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Internal server error' }));
        }
    }
};

// ═══════════════════════════════════════════════════════════════════════════
// ALL API ROUTES NOW IN ROUTE MODULES:
// - /api/cboe/*, /api/iv/*, /api/yahoo/* → src/routes/cboeRoutes.js
// - /api/update/*, /api/version, /api/restart → src/routes/updateRoutes.js
// - /api/ai/* (17 endpoints) → src/routes/aiRoutes.js
// ═══════════════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════════════
// BUILD STRATEGY ADVISOR PROMPT - Moved to src/services/promptBuilders.js
// ═══════════════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════════════
// PROMPT BUILDERS (continued) - Moved to src/services/promptBuilders.js
// Functions: buildIdeaPrompt, buildStrategyAdvisorPrompt
// ═══════════════════════════════════════════════════════════════════════════

// ============================================================================
// AI CALLING FUNCTIONS - Now imported from AIService.js
// callAI, callGrok, callOllama, callMoE are destructured at top of file
// ============================================================================

// Use main handler as Express middleware
app.use(mainHandler);

// Create HTTP server with Express app
// Global Express error handler (catches route errors)
app.use((err, req, res, next) => {
    console.error('[EXPRESS ERROR]', err.message);
    if (!res.headersSent) {
        res.status(500).json({ error: 'Internal server error', details: err.message });
    }
});

const server = http.createServer(app);

// Create Socket.IO server for real-time streaming
const io = new SocketIOServer(server, {
    cors: {
        origin: (origin, callback) => {
            // Allow same-origin (no Origin header) and localhost origins only
            if (!origin || isLocalOrigin(origin)) return callback(null, true);
            callback(new Error('Not allowed by CORS'));
        },
        methods: ['GET', 'POST']
    }
});

// Initialize streaming routes with Socket.IO
streamingRoutes.init({ app, socketIO: io });

// Initialize Autonomous Trader (after Socket.IO is ready)
AutonomousTraderService.init({
    AIService,
    MarketDataService,
    DataService,
    DiscoveryService,
    promptBuilders,
    socketIO: io
});

// Handle uncaught exceptions to prevent server crash
process.on('uncaughtException', (err) => {
    console.error('[FATAL] Uncaught exception:', err.message);
    console.error(err.stack);
});

process.on('unhandledRejection', (reason, promise) => {
    console.error('[FATAL] Unhandled rejection:', reason);
});

server.listen(PORT, '127.0.0.1', () => {
    const version = getLocalVersion();
    console.log(`
╔════════════════════════════════════════════════════╗
║           🏠 WheelHouse Server v${version.padEnd(6)}            ║
╠════════════════════════════════════════════════════╣
║  URL: http://localhost:${PORT}                       ║
║                                                    ║
║  Features:                                         ║
║  • Static file serving                             ║
║  • CBOE options proxy at /api/cboe/{TICKER}.json   ║
║  • Settings API at /api/settings                   ║
║  • Update check at /api/update/check               ║
║  • Real-time streaming at /api/streaming/*         ║
╚════════════════════════════════════════════════════╝
`);
});
