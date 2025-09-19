import React from 'react';
import ChatInterface from './components/ChatInterface';
import FileExplorer from './components/FileExplorer';

function App() {
  return (
    <div className="h-screen overflow-hidden bg-zinc-900 text-gray-100 font-mono grid grid-cols-2 gap-4 p-4">
      <div className="h-full bg-gray-800/70 shadow-2xl rounded-2xl flex flex-col border-r border-gray-700 p-6">
        <h2 className="text-2xl font-bold mb-4 text-blue-400">File Explorer</h2>
        <FileExplorer />
      </div>
      <div className="h-full bg-gray-800/70 shadow-2xl rounded-2xl flex flex-col p-6">
        <h2 className="text-2xl font-bold mb-4 text-green-400">Agent Chat</h2>
        <ChatInterface />
      </div>
    </div>
  );
}

export default App;