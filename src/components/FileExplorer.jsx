import React, { useState, useEffect } from 'react';
import { API_BASE_URL } from '../config';

function FileExplorer() {
  const [currentPath, setCurrentPath] = useState('/');
  const [items, setItems] = useState([]);
  const [selectedFileContent, setSelectedFileContent] = useState('');
  const [error, setError] = useState(null);

  const fetchDirectoryContents = async (path) => {
    try {
      const response = await fetch(`${API_BASE_URL}/api/files/list?path=${encodeURIComponent(path)}`);
      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }
      const data = await response.json();
      setItems(data);
      setError(null);
    } catch (e) {
      setError(`Failed to list directory: ${e.message}`);
      setItems([]);
    }
  };

  const handleItemClick = async (item) => {
    const newPath = `${currentPath === '/' ? '' : currentPath}/${item.name}`;
    if (item.isDirectory) {
      setCurrentPath(newPath);
      setSelectedFileContent(''); // Clear content when navigating directories
    } else {
      // Read file content
      try {
        const response = await fetch(`${API_BASE_URL}/api/files/read?path=${encodeURIComponent(newPath)}`);
        if (!response.ok) {
          throw new Error(`HTTP error! status: ${response.status}`);
        }
        const content = await response.text();
        setSelectedFileContent(content);
        setError(null);
      } catch (e) {
        setError(`Failed to read file: ${e.message}`);
        setSelectedFileContent('');
      }
    }
  };

  const navigateUp = () => {
    const parentPath = currentPath.substring(0, currentPath.lastIndexOf('/'));
    setCurrentPath(parentPath === '' ? '/' : parentPath);
    setSelectedFileContent('');
  };

  useEffect(() => {
    fetchDirectoryContents(currentPath);
  }, [currentPath]);

  return (
    <div className="flex flex-col h-full">
      <div className="mb-4 flex items-center text-lg font-bold flex-shrink-0">
        <strong>Current Path:</strong> <span className="ml-2 text-gray-300">{currentPath}</span>
        {currentPath !== '/' && (
          <button
            onClick={navigateUp}
            className="ml-4 px-3 py-1.5 bg-blue-600 text-white rounded-md hover:bg-blue-800 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 focus:ring-offset-gray-800 transition-all duration-200 ease-in-out active:scale-95"
          >
            Up
          </button>
        )}
      </div>
      {error && <div className="text-red-600 mb-4 font-medium flex-shrink-0">Error: {error}</div>}
      <div className="flex-grow overflow-y-auto mb-4 border border-gray-700 rounded-md bg-gray-900 p-3 space-y-0.5 hide-scrollbar min-h-0">
        {items.length === 0 && !error ? (
          <div className="text-gray-500 p-2">No items found or directory is empty.</div>
        ) : (
          items.map((item, index) => (
            <div
              key={index}
              onClick={() => handleItemClick(item)}
              className={`cursor-pointer p-1.5 rounded-md hover:bg-gray-700/50 flex items-center gap-2 transition-all duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 focus:ring-offset-gray-800 ${item.isDirectory ? 'text-blue-400 font-medium' : 'text-gray-300'}`}
            >
              {item.isDirectory ? (
                <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5 text-blue-500" viewBox="0 0 20 20" fill="currentColor">
                  <path fillRule="evenodd" d="M2 6a2 2 0 012-2h4l2 2h4a2 2 0 012 2v6a2 2 0 01-2 2H4a2 2 0 01-2-2V6z" clipRule="evenodd" />
                </svg>
              ) : (
                <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5 text-gray-400" viewBox="0 0 20 20" fill="currentColor">
                  <path fillRule="evenodd" d="M4 4a2 2 0 012-2h4.586a1 1 0 01.707.293l3.414 3.414a1 1 0 01.293.707V16a2 2 0 01-2 2H6a2 2 0 01-2-2V4zm2 6a1 1 0 011-1h6a1 1 0 110 2H7a1 1 0 01-1-1zm1-3a1 1 0 100 2h2a1 1 0 100-2H7z" clipRule="evenodd" />
                </svg>
              )}
              {item.name}
            </div>
          ))
        )}
      </div>
      {selectedFileContent && (
        <div className="border border-gray-700 p-4 bg-gray-900 rounded-md overflow-y-auto max-h-48 mt-4 flex-shrink-0">
          <strong className="block text-lg font-bold mb-2 text-blue-400">File Content:</strong>
          <pre className="whitespace-pre-wrap break-all text-xs font-mono text-gray-300">{selectedFileContent}</pre>
        </div>
      )}
    </div>
  );
}

export default FileExplorer;
