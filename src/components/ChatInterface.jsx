import React, { useState, useEffect, useRef } from 'react';
import { API_BASE_URL } from '../config';

function ChatInterface() {
  const [messages, setMessages] = useState([]);
  const [inputValue, setInputValue] = useState('');
  const messagesEndRef = useRef(null);
  const ws = useRef(null); // WebSocket instance
  const [isAgentWaitingForInput, setIsAgentWaitingForInput] = useState(false);
  const [currentRequestId, setCurrentRequestId] = useState(null);

  const sessionId = useRef(`session-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`);

  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  };

  useEffect(() => {
    // Establish WebSocket connection
    ws.current = new WebSocket(`${API_BASE_URL.replace('http', 'ws')}/ws?sessionId=${sessionId.current}`);

    ws.current.onopen = () => {
      console.log('WebSocket connected');
      // Send session ID immediately upon connection
      ws.current.send(JSON.stringify({ type: 'session_init', sessionId: sessionId.current }));
    };

    ws.current.onmessage = (event) => {
      const message = JSON.parse(event.data);
      console.log('Received WebSocket message:', message);

      if (message.type === 'user_input_request') {
        setMessages((prevMessages) => [...prevMessages, { type: 'agent', content: `Agent needs input: ${message.content}` }]);
        setIsAgentWaitingForInput(true);
        setCurrentRequestId(message.requestId);
      } else if (message.type !== 'debug') { // Filter out debug messages
        setMessages((prevMessages) => [...prevMessages, message]);
      }
    };

    ws.current.onclose = () => {
      console.log('WebSocket disconnected');
    };

    ws.current.onerror = (error) => {
      console.error('WebSocket error:', error);
      setMessages((prevMessages) => [...prevMessages, { type: 'agent', content: `WebSocket Error: ${error.message}` }]);
    };

    // Cleanup on component unmount
    return () => {
      ws.current?.close();
    };
  }, []);

  useEffect(scrollToBottom, [messages]);

  const handleSendMessage = async (e) => {
    e.preventDefault();
    if (inputValue.trim() === '') return;

    const userMessage = { type: 'user', content: inputValue };
    setMessages((prevMessages) => [...prevMessages, userMessage]);
    setInputValue('');

    if (isAgentWaitingForInput) {
      // Send user input response via WebSocket
      if (ws.current && ws.current.readyState === WebSocket.OPEN) {
        ws.current.send(JSON.stringify({
          type: 'user_input_response',
          requestId: currentRequestId,
          value: inputValue,
        }));
        setIsAgentWaitingForInput(false);
        setCurrentRequestId(null);
      } else {
        setMessages((prevMessages) => [...prevMessages, { type: 'agent', content: 'Error: WebSocket not connected to send user input.' }]);
      }
    } else {
      // Send initial goal via HTTP POST
      try {
        const response = await fetch(`${API_BASE_URL}/api/agent/message`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Session-ID': sessionId.current,
          },
          body: JSON.stringify({ message: inputValue }),
        });

        if (!response.ok) {
          const errorText = await response.text();
          setMessages((prevMessages) => [...prevMessages, { type: 'agent', content: `Error: ${errorText}` }]);
          return;
        }

        setMessages((prevMessages) => [...prevMessages, { type: 'agent', content: `Initial goal sent to agent. Agent's responses will appear below.` }]);

      } catch (error) {
        console.error('Error sending initial goal to agent:', error);
        setMessages((prevMessages) => [...prevMessages, { type: 'agent', content: `Network Error: ${error.message}` }]);
      }
    }
  };

  return (
    <div className="flex flex-col h-full">
      <div className="flex-grow overflow-y-auto mb-4 p-3 border border-gray-700 rounded-md bg-gray-900 space-y-2 hide-scrollbar min-h-0">
        {messages.map((msg, index) => (
          <div
            key={index}
            className={`flex ${msg.type === 'user' ? 'justify-end' : 'justify-start'}`}
          >
            <div
              className={`py-1.5 px-3 rounded-md text-xs ${msg.type === 'user'
                ? 'bg-blue-700/30 text-blue-300'
                : msg.type === 'user_input_request'
                  ? 'bg-yellow-900/30 text-yellow-300 border-l-4 border-yellow-600'
                  : 'bg-gray-800 text-gray-300'
              }`}
            >
              {msg.content}
            </div>
          </div>
        ))}
        <div ref={messagesEndRef} />
      </div>
      <form onSubmit={handleSendMessage} className="flex gap-2 flex-shrink-0">
        <input
          type="text"
          value={inputValue}
          onChange={(e) => setInputValue(e.target.value)}
          placeholder={isAgentWaitingForInput ? "Agent is waiting for your input..." : "Type your message..."}
          className="flex-grow p-2.5 border border-gray-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 bg-gray-800 text-gray-100 placeholder-gray-400 transition-all duration-200 ease-in-out hover:border-blue-500"
        />
        <button
          type="submit"
          className="px-4 py-2.5 bg-blue-500 text-white rounded-lg hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 focus:ring-offset-gray-800 transition-all duration-200 ease-in-out active:scale-95"
        >
          Send
        </button>
      </form>
    </div>
  );
}

export default ChatInterface;