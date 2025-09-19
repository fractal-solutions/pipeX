import QflowAgent from './src/qflowAgent';
import { getToolDefinitions } from './src/tool-definitions';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

// Map to hold ongoing agent runs for different sessions/users
const agentSessions = new Map<string, QflowAgent>();
// Map to hold WebSocket connections, keyed by sessionId
const connectedClients = new Map<string, WebSocket>();

// Helper to get or create an agent session
function getAgentSession(sessionId: string): QflowAgent {
  if (!agentSessions.has(sessionId)) {
    // Create a message sender for this session's agent
    const messageSender = (message: any) => {
      const client = connectedClients.get(sessionId);
      if (client && client.readyState === WebSocket.OPEN) {
        client.send(JSON.stringify(message));
      } else {
        console.warn(`No active WebSocket client for session ${sessionId} to send message:`, message);
      }
    };
    agentSessions.set(sessionId, new QflowAgent(messageSender));
  }
  return agentSessions.get(sessionId)!;
}

const server = Bun.serve({
  port: 3001,
  fetch(req, server) {
    const url = new URL(req.url);
    const sessionId = req.headers.get('X-Session-ID') || 'default-session';

    // Handle WebSocket upgrade requests
    if (url.pathname === '/ws' && req.headers.get('Upgrade') === 'websocket') {
      const requestedSessionId = url.searchParams.get('sessionId') || 'default-session';
      const success = server.upgrade(req, {
        data: { sessionId: requestedSessionId },
      });
      if (success) {
        return; // Do not return a Response, Bun handles the upgrade
      }
    }

    // Handle CORS preflight requests
    if (req.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': 'http://localhost:5173',
          'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, X-Session-ID',
          'Access-Control-Max-Age': '86400',
        },
      });
    }

    // Set CORS headers for all actual responses
    const corsHeaders = {
      'Access-Control-Allow-Origin': 'http://localhost:5173',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Session-ID',
    };

    // Agent API (for initial goal submission)
    if (url.pathname === '/api/agent/message' && req.method === 'POST') {
      return (async () => {
        try {
          const { message } = await req.json();
          if (!message) {
            return new Response('Bad Request: Message is required', { status: 400, headers: corsHeaders });
          }

          const currentAgent = getAgentSession(sessionId);
          await currentAgent.run(message); // Await the agent's run

          return new Response('Agent message received', { status: 200, headers: corsHeaders });
        } catch (error: any) {
          console.error('Error processing agent message:', error);
          return new Response(`Internal Server Error: ${error.message}`, { status: 500, headers: corsHeaders });
        }
      })();
    }

    // File System API
    const filesRoot = path.resolve(process.cwd(), '../');

    if (url.pathname === '/api/files/list' && req.method === 'GET') {
      return (async () => {
        try {
          let dirPath = url.searchParams.get('path');
          let absolutePath;

          if (!dirPath || dirPath === '/') {
            absolutePath = filesRoot;
          } else {
            // Ensure dirPath is relative to filesRoot
            const relativeDirPath = dirPath.startsWith('/') ? dirPath.substring(1) : dirPath;
            absolutePath = path.resolve(filesRoot, relativeDirPath);
          }

          if (!absolutePath.startsWith(filesRoot)) {
            return new Response('Forbidden: Access denied', { status: 403, headers: corsHeaders });
          }

          const dirents = await fs.readdir(absolutePath, { withFileTypes: true });
          const items = dirents.map(dirent => ({
            name: dirent.name,
            isDirectory: dirent.isDirectory(),
          }));
          return new Response(JSON.stringify(items), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        } catch (error: any) {
          console.error('Error listing directory:', error);
          return new Response(`Internal Server Error: ${error.message}`, { status: 500, headers: corsHeaders });
        }
      })();
    }

    if (url.pathname === '/api/files/read' && req.method === 'GET') {
      return (async () => {
        try {
          const filePath = url.searchParams.get('path');
          if (!filePath) {
            return new Response('Bad Request: File path is required', { status: 400, headers: corsHeaders });
          }
          const absolutePath = path.resolve(filesRoot, filePath);

          if (!absolutePath.startsWith(filesRoot)) {
            return new Response('Forbidden: Access denied', { status: 403, headers: corsHeaders });
          }

          const content = await fs.readFile(absolutePath, 'utf8');
          return new Response(content, { headers: { 'Content-Type': 'text/plain', ...corsHeaders } });
        } catch (error: any) {
          console.error('Error reading file:', error);
          return new Response(`Internal Server Error: ${error.message}`, { status: 500, headers: corsHeaders });
        }
      })();
    }

    if (url.pathname === '/api/files/write' && req.method === 'POST') {
      return (async () => {
        try {
          const { filePath, content } = await req.json();
          if (!filePath || content === undefined) {
            return new Response('Bad Request: File path and content are required', { status: 400, headers: corsHeaders });
          }
          const absolutePath = path.resolve(filesRoot, filePath);

          if (!absolutePath.startsWith(filesRoot)) {
            return new Response('Forbidden: Access denied', { status: 403, headers: corsHeaders });
          }

          await fs.writeFile(absolutePath, content, 'utf8');
          return new Response('File written successfully', { status: 200, headers: corsHeaders });
        } catch (error: any) {
          console.error('Error writing file:', error);
          return new Response(`Internal Server Error: ${error.message}`, { status: 500, headers: corsHeaders });
        }
      })();
    }

    // Serve static files from the frontend build directory
    const frontendDistPath = path.join(import.meta.dir, '../dist');
    const filePath = path.join(frontendDistPath, url.pathname === '/' ? 'index.html' : url.pathname);

    if (!filePath.startsWith(frontendDistPath)) {
      return new Response('Forbidden: Access denied', { status: 403, headers: corsHeaders });
    }

    try {
      const file = Bun.file(filePath);
      return new Response(file, { headers: corsHeaders });
    } catch (error) {
      return new Response('Not Found', { status: 404, headers: corsHeaders });
    }
  },
  websocket: {
    open(ws) {
      console.log(`WebSocket opened for session: ${ws.data.sessionId}`);
      connectedClients.set(ws.data.sessionId, ws);
    },
    message(ws, message) {
      // Handle incoming WebSocket messages (e.g., user input responses)
      try {
        const parsedMessage = JSON.parse(message.toString());
        if (parsedMessage.type === 'user_input_response') {
          const currentAgent = agentSessions.get(ws.data.sessionId);
          if (currentAgent) {
            currentAgent.resolveUserInput(parsedMessage.requestId, parsedMessage.value);
          } else {
            console.warn(`Agent session not found for WebSocket message: ${ws.data.sessionId}`);
          }
        } else {
          console.warn(`Unknown WebSocket message type: ${parsedMessage.type}`);
        }
      } catch (error) {
        console.error('Error parsing WebSocket message:', error);
      }
    },
    close(ws) {
      console.log(`WebSocket closed for session: ${ws.data.sessionId}`);
      connectedClients.delete(ws.data.sessionId);
    },
    error(ws, error) {
      console.error(`WebSocket error for session ${ws.data.sessionId}:`, error);
    },
  },
});

console.log(`Bun server listening on http://localhost:${server.port}`);
